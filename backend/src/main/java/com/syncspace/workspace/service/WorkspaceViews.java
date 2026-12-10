package com.syncspace.workspace.service;

import com.syncspace.file.storage.ObjectStorage;
import com.syncspace.file.storage.StorageProperties;
import com.syncspace.user.service.UserDirectory;
import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.access.WorkspacePolicy;
import com.syncspace.workspace.api.WorkspaceDtos.OwnerView;
import com.syncspace.workspace.api.WorkspaceDtos.PreferencesDto;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceDetail;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceSummary;
import com.syncspace.workspace.domain.Workspace;
import com.syncspace.workspace.domain.WorkspacePreferences;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.repository.WorkspaceMembershipRepository;
import java.net.URI;
import java.util.Set;
import org.springframework.stereotype.Component;

/** Entity → DTO mapping, including short-lived presigned avatar URLs. */
@Component
public class WorkspaceViews {

    private final ObjectStorage storage;
    private final StorageProperties storageProps;
    private final WorkspaceMembershipRepository memberships;
    private final UserDirectory users;

    public WorkspaceViews(ObjectStorage storage, StorageProperties storageProps,
            WorkspaceMembershipRepository memberships, UserDirectory users) {
        this.storage = storage;
        this.storageProps = storageProps;
        this.memberships = memberships;
        this.users = users;
    }

    public URI avatarUrl(Workspace w) {
        String key = w.getAvatarKey();
        if (key == null) return null;
        return storage.presignDownload(key, AvatarKeys.contentTypeOf(key), storageProps.downloadUrlTtl());
    }

    public WorkspaceSummary summary(Workspace w, WorkspaceRole role, long memberCount) {
        return new WorkspaceSummary(w.getId(), w.getName(), w.getSlug(), w.getDescription(), w.getIconEmoji(),
                w.getIconColor(), avatarUrl(w), w.getStatus(), role, memberCount, w.getOwnerId(), w.getCreatedAt(),
                w.getUpdatedAt(), w.getArchivedAt(), w.getDeletedAt(), w.getPurgeAfter());
    }

    public WorkspaceDetail detail(Workspace w, WorkspaceRole role) {
        Set<WorkspacePermission> perms = WorkspacePolicy.permissionsOf(role);
        OwnerView owner = users.find(w.getOwnerId())
                .map(p -> new OwnerView(p.id(), p.fullName(), p.username()))
                .orElse(new OwnerView(w.getOwnerId(), "Unknown", null));
        // Workspace preferences are administrative settings: only shown to those who can change them.
        PreferencesDto prefs = perms.contains(WorkspacePermission.UPDATE_SETTINGS) ? prefs(w.getPreferences()) : null;
        return new WorkspaceDetail(w.getId(), w.getName(), w.getSlug(), w.getDescription(), w.getIconEmoji(),
                w.getIconColor(), avatarUrl(w), w.getStatus(), role, perms,
                WorkspacePolicy.invitableRoles(role, w.getPreferences()), memberships.countByWorkspace(w.getId()),
                owner, prefs, w.getCreatedAt(), w.getUpdatedAt(), w.getArchivedAt(), w.getDeletedAt(),
                w.getPurgeAfter(), w.getVersion());
    }

    public static PreferencesDto prefs(WorkspacePreferences p) {
        return new PreferencesDto(p.adminsCanInvite(), p.allowedEmailDomains(), p.invitationExpiryDays(),
                p.defaultInviteRole());
    }
}
