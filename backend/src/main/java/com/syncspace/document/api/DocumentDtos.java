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
            @Schema(description = "Default: the parent's visibility, or WORKSPACE at the top level")
            DocumentVisibility visibility) {}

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
