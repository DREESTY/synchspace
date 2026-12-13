package com.syncspace.collab;

import com.syncspace.collab.CollabDtos.CollabAuthorization;
import com.syncspace.collab.CollabDtos.CollabAuthorizeRequest;
import com.syncspace.collab.CollabDtos.InitialContent;
import com.syncspace.collab.CollabDtos.InitialContentRequest;
import com.syncspace.collab.CollabDtos.SourceStep;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.security.AuthenticatedUser;
import com.syncspace.common.security.SessionJwtAuthenticationConverter;
import com.syncspace.common.security.UserAuthentication;
import com.syncspace.document.access.DocumentAccessPolicy;
import com.syncspace.document.access.DocumentErrors;
import com.syncspace.document.domain.ContentSourceType;
import com.syncspace.document.domain.Document;
import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.repository.DocumentPermissionRepository;
import com.syncspace.document.repository.DocumentRepository;
import com.syncspace.workspace.access.DeniedActionRecorder;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.AuthenticationException;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Decides whether a user may open (or keep open) a document room on the collab server. The
 * backend is the only authority (decision D): the collab server knows the token and the room name,
 * nothing about roles, grants or visibility.
 *
 * <p>The same checks as a REST read, in the same order: the access token is signature-valid, unexpired
 * and for this issuer and audience; its session is live and its token version current (exactly
 * {@link SessionJwtAuthenticationConverter}); the user is a member of the active workspace; the
 * document is in that workspace and not in the trash; and {@link DocumentAccessPolicy} gives at least
 * VIEW. Anything else is 404, whatever the reason, so a room name reveals nothing. In particular a
 * workspace owner or admin gets 404 for someone else's private page unless they hold a grant
 * (decision C): content is never served to them.
 */
@Service
public class CollabAuthorizationService {

    private final JwtDecoder decoder;
    private final SessionJwtAuthenticationConverter sessions;
    private final WorkspaceAccess access;
    private final DocumentRepository documents;
    private final DocumentPermissionRepository grants;
    private final DeniedActionRecorder denials;
    private final JdbcTemplate jdbc;

    public CollabAuthorizationService(JwtDecoder decoder, SessionJwtAuthenticationConverter sessions,
            WorkspaceAccess access, DocumentRepository documents, DocumentPermissionRepository grants,
            DeniedActionRecorder denials, JdbcTemplate jdbc) {
        this.jdbc = jdbc;
        this.decoder = decoder;
        this.sessions = sessions;
        this.access = access;
        this.documents = documents;
        this.grants = grants;
        this.denials = denials;
    }

    @Transactional(readOnly = true)
    public CollabAuthorization authorize(CollabAuthorizeRequest req) {
        Jwt jwt;
        AuthenticatedUser user;
        try {
            jwt = decoder.decode(req.accessToken());
            user = ((UserAuthentication) sessions.convert(jwt)).getPrincipal();
        } catch (JwtException | AuthenticationException e) {
            throw invalidToken();
        }
        AccessContext a = access.activeFor(req.workspaceId(), user.userId()).orElseThrow(DocumentErrors::notFound);
        Optional<Document> found = documents.findInWorkspace(a.workspaceId(), req.documentId());
        if (found.isEmpty() || found.get().isInTrash()) throw DocumentErrors.notFound();
        Document d = found.get();
        DocumentAccess level = DocumentAccessPolicy.access(a.role(), a.userId(), d.facts(),
                grants.findAccess(d.getId(), a.userId()).orElse(null));
        if (!level.canRead()) {
            if (req.isConnect()) {
                denials.record("document.action_denied", a,
                        Map.of("action", "collab.open", "documentId", d.getId().toString()));
            }
            throw DocumentErrors.notFound();
        }
        return new CollabAuthorization(user.userId(), user.sessionId(), a.workspaceId(), d.getId(), level.name(),
                !level.canEdit(), jwt.getExpiresAt());
    }

    /** Sources followed back through never-opened pages (a copy of a copy of a template…). */
    public static final int MAX_SOURCE_CHAIN = 4;

    /**
     * Where a page's first content comes from (M8). The caller must be able to open the page (the
     * same checks as {@link #authorize}). Copying content is then allowed only if whoever created
     * the page can still read the source right now: a member removed since, a source moved to the
     * trash or made unreadable, and the page simply starts empty. So creating a page "from" a page
     * you can't read, or lost access to, never reveals its content.
     */
    @Transactional(readOnly = true)
    public InitialContent initialContent(InitialContentRequest req) {
        authorize(new CollabAuthorizeRequest(req.workspaceId(), req.documentId(), req.accessToken(), "RECHECK"));
        List<SourceStep> steps = new ArrayList<>();
        Document d = documents.findInWorkspace(req.workspaceId(), req.documentId()).orElseThrow(DocumentErrors::notFound);
        for (int i = 0; i < MAX_SOURCE_CHAIN && d != null; i++) {
            ContentSourceType type = d.getContentSourceType();
            if (type == null) {
                steps.add(new SourceStep(d.getId(), "NONE", null, null, false, Map.of()));
                break;
            }
            if (type == ContentSourceType.BUILT_IN_TEMPLATE) {
                steps.add(new SourceStep(d.getId(), type.name(), d.getContentSourceKey(), null, true, Map.of()));
                break;
            }
            Document source = documents.findInWorkspace(req.workspaceId(), d.getContentSourceId())
                    .filter(s -> !s.isInTrash()).orElse(null);
            boolean allowed = source != null && (type != ContentSourceType.TEMPLATE || source.isTemplate())
                    && creatorCanRead(d, source);
            steps.add(new SourceStep(d.getId(), type.name(), null, d.getContentSourceId(), allowed,
                    allowed ? copiedAttachments(d.getId()) : Map.of()));
            d = allowed ? source : null;
        }
        return new InitialContent(steps);
    }

    private boolean creatorCanRead(Document page, Document source) {
        return access.activeFor(page.getWorkspaceId(), page.getCreatedBy())
                .map(c -> DocumentAccessPolicy.access(c.role(), c.userId(), source.facts(),
                        grants.findAccess(source.getId(), c.userId()).orElse(null)).canRead())
                .orElse(false);
    }

    private Map<UUID, UUID> copiedAttachments(UUID documentId) {
        Map<UUID, UUID> out = new LinkedHashMap<>();
        jdbc.query("select source_attachment_id, id from attachments where document_id = ?"
                + " and source_attachment_id is not null",
                rs -> {
                    out.put(rs.getObject(1, UUID.class), rs.getObject(2, UUID.class));
                }, documentId);
        return out;
    }

    static ApiException invalidToken() {
        return new ApiException(HttpStatus.UNAUTHORIZED, "INVALID_ACCESS_TOKEN",
                "The access token is invalid, expired or no longer valid for its session.");
    }
}
