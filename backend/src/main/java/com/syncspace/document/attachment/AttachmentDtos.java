package com.syncspace.document.attachment;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;
import java.net.URI;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Request and response bodies of the attachment API (docs/API_DOCUMENTATION.md, "Attachments"). */
public final class AttachmentDtos {

    private AttachmentDtos() {}

    /** The file the browser wants to upload; checked again against its bytes on confirm. */
    public record StartUploadRequest(
            @NotBlank @Size(max = 1024) String filename,
            @NotBlank @Size(max = 100) String contentType,
            @NotNull @Positive Long size) {}

    /** Where to PUT the file: send exactly {@code headers}; the URL works until {@code expiresAt}. */
    public record UploadTicket(UUID uploadId, URI url, String method, Map<String, String> headers, Instant expiresAt,
            long maxBytes) {}

    /** {@code kind} is IMAGE or PDF; {@code width}/{@code height} for images only. */
    public record AttachmentView(UUID id, UUID documentId, String filename, String mimeType, String kind,
            long sizeBytes, Integer width, Integer height, UUID uploaderId, Instant createdAt) {}

    public record AttachmentList(List<AttachmentView> items) {}

    /** A short-lived link to the file; request a new one when it expires. */
    public record DownloadLink(URI url, Instant expiresAt) {}

    /** Attachment storage of a workspace: everything counted against the quota. */
    public record StorageUsage(long usedBytes, long quotaBytes, long maxFileBytes) {}
}
