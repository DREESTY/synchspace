package com.syncspace.file.storage;

import java.net.URI;
import java.time.Duration;
import java.util.Map;
import java.util.Optional;

/**
 * Private object storage behind presigned URLs. Business code depends only on this interface;
 * {@link S3ObjectStorage} talks the S3 API (MinIO locally, AWS S3 / R2 / any S3-compatible
 * provider in production). Objects are never public: every read goes through a short-lived URL.
 */
public interface ObjectStorage {

    /** A URL the browser can PUT the object to, plus headers it must send unchanged. */
    record PresignedUpload(URI url, String method, Map<String, String> headers, java.time.Instant expiresAt) {}

    record ObjectInfo(long size, String contentType) {}

    PresignedUpload presignUpload(String key, String contentType, long contentLength, Duration ttl);

    /** Download URL that forces the given content type and {@code inline} disposition. */
    default URI presignDownload(String key, String contentType, Duration ttl) {
        return presignDownload(key, contentType, "inline", ttl);
    }

    /**
     * Download URL that forces the given content type and {@code Content-Disposition} header value
     * (for example {@code attachment; filename="report.pdf"}), so the stored object is never served
     * with a type or disposition of the uploader's choosing.
     */
    URI presignDownload(String key, String contentType, String contentDisposition, Duration ttl);

    Optional<ObjectInfo> head(String key);

    /** Reads the whole object; throws {@link TooLargeException} beyond {@code maxBytes}. */
    byte[] read(String key, long maxBytes);

    /**
     * Writes {@code data} as the object (server side; no presigned URL exists for the key, so only
     * the server can write it). Used to store validated bytes where an upload URL can't replace them.
     */
    void put(String key, byte[] data, String contentType);

    /**
     * Copies an object to a new key inside the store (no bytes pass through the server), keeping
     * its content type. Used to give a duplicated page its own files.
     */
    void copy(String sourceKey, String targetKey);

    void delete(String key);

    final class TooLargeException extends RuntimeException {
        public TooLargeException(long size, long max) {
            super("object is " + size + " bytes, limit " + max);
        }
    }
}
