package com.syncspace.document.attachment;

import java.time.Duration;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;
import org.springframework.context.annotation.Configuration;

/**
 * {@code syncspace.attachments}: upload limits and download-link lifetime for document attachments.
 *
 * @param maxBytes            largest file accepted (default 10 MB)
 * @param workspaceQuotaBytes all attachments of a workspace, trashed pages' included, plus uploads
 *                            in progress (default 1 GB)
 * @param maxPerDocument      attachments (and uploads in progress) per page
 * @param maxImageSide        widest/tallest image accepted, in pixels
 * @param downloadUrlTtl      how long a download link works once issued. Every new link re-checks
 *                            access; a link issued before access was revoked keeps working this long
 * @param deletionInterval    how often queued storage objects are deleted
 * @param maxConcurrentChecks uploads validated at the same time by this server. Decoding is
 *                            memory-hungry (a progressive 8192×8192 JPEG needs ~400 MB of native
 *                            memory however small the file), so confirms beyond this wait their turn
 * @param checkWait           how long a confirm waits for a turn before a retryable 503
 */
@ConfigurationProperties("syncspace.attachments")
public record AttachmentProperties(
        long maxBytes,
        long workspaceQuotaBytes,
        int maxPerDocument,
        int maxImageSide,
        Duration downloadUrlTtl,
        Duration deletionInterval,
        @DefaultValue("2") int maxConcurrentChecks,
        @DefaultValue("PT20S") Duration checkWait) {

    @Configuration
    @EnableConfigurationProperties(AttachmentProperties.class)
    static class Config {}
}
