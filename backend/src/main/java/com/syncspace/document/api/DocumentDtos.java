package com.syncspace.document.api;

import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentVisibility;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/** Request and response bodies of the documents API. Titles only, never content. */
public final class DocumentDtos {

    private DocumentDtos() {}

    public record CreateDocumentRequest(
            @Schema(description = "Optional client-generated UUIDv7. Repeating a create with the same id is safe:"
                    + " the same user gets 200 with the document's current state; any other use is 409"
                    + " DOCUMENT_ID_CONFLICT") UUID id,
            @Schema(description = "Parent page (EDIT required); omit for a top-level page") UUID parentId,
            @Size(max = 200) String title,
            @Schema(description = "Default: the parent's visibility, or WORKSPACE at the top level. A copy of a"
                    + " PRIVATE page or template is PRIVATE (WORKSPACE is refused: 400 PRIVATE_SOURCE)")
            DocumentVisibility visibility,
            @Schema(description = "Start from a built-in template (GET /templates). At most one source")
            @Size(max = 64) String templateKey,
            @Schema(description = "Start from a workspace template you can read; its files are copied")
            UUID templateId,
            @Schema(description = "Copy this page (not its sub-pages, never its sharing); its files are copied."
                    + " Default title \"Copy of …\", placed right after it") UUID duplicateOf) {

        /** A plain create, as before M8. */
        public CreateDocumentRequest(UUID id, UUID parentId, String title, DocumentVisibility visibility) {
            this(id, parentId, title, visibility, null, null, null);
        }
    }

    public record SaveAsTemplateRequest(
            @Schema(description = "Optional client-generated UUIDv7 for the template (safe to retry)") UUID id,
            @Schema(description = "Default: the page's title") @Size(max = 200) String title) {}

    public record BuiltInTemplateSummary(String key, String title, String description) {}

    public record TemplateSummary(
            UUID id,
            String title,
            String iconEmoji,
            DocumentVisibility visibility,
            @Schema(description = "Your effective access") DocumentAccess access,
            UUID ownerId,
            Instant updatedAt,
            long version) {}

    public record TemplateList(
            @Schema(description = "Always available, in this order") List<BuiltInTemplateSummary> builtIn,
            @Schema(description = "Workspace templates you can read, most recently changed first")
            List<TemplateSummary> workspace) {}

    public record UpdateDocumentRequest(
            @Schema(description = "Omit to keep; '' for untitled") @Size(max = 200) String title,
            @Schema(description = "Omit to keep; '' to remove the icon") @Size(max = 16) String iconEmoji,
            @Schema(description = "The version you edited; 409 VERSION_CONFLICT if it changed") @NotNull Long version) {}

    public record MoveDocumentRequest(
            @Schema(description = "New parent; omit for the top level") UUID parentId,
            @Schema(description = "Place right after this sibling") UUID afterId,
            @Schema(description = "Place right before this sibling. Neither: at the end") UUID beforeId,
            @Schema(description = "The version you moved; 409 VERSION_CONFLICT if it changed") @NotNull Long version) {}

    public record DocumentSummary(
            UUID id,
            UUID parentId,
            String title,
            String iconEmoji,
            DocumentVisibility visibility,
            @Schema(description = "Your effective access") DocumentAccess access,
            @Schema(description = "Has child pages you can see") boolean hasChildren,
            UUID ownerId,
            Instant updatedAt,
            long version) {}

    public record DocumentPage(
            List<DocumentSummary> items,
            @Schema(description = "Opaque; pass back as ?cursor= for the next page. Null on the last page") String nextCursor) {}

    public record PathItem(UUID id, String title, String iconEmoji) {}

    public record DocumentDetail(
            UUID id,
            UUID workspaceId,
            UUID parentId,
            String title,
            String iconEmoji,
            DocumentVisibility visibility,
            boolean template,
            @Schema(description = "Your effective access") DocumentAccess access,
            @Schema(description = "You may move it to the trash") boolean canTrash,
            boolean hasChildren,
            @Schema(description = "Ancestors you can see, top level first") List<PathItem> path,
            UUID ownerId,
            UUID createdBy,
            UUID lastEditorId,
            Instant createdAt,
            Instant updatedAt,
            long version) {}

    public record TrashItem(
            UUID id,
            String title,
            String iconEmoji,
            DocumentVisibility visibility,
            UUID ownerId,
            UUID deletedBy,
            Instant deletedAt,
            @Schema(description = "Deleted for good after this") Instant purgeAfter) {}

    public record TrashPage(List<TrashItem> items, String nextCursor) {}

    public record RecentItem(
            UUID id,
            String title,
            String iconEmoji,
            DocumentVisibility visibility,
            DocumentAccess access,
            Instant visitedAt,
            Instant updatedAt) {}

    public record RecentList(List<RecentItem> items) {}
}
