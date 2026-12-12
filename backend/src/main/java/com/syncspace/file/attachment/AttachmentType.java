package com.syncspace.file.attachment;

import java.util.Locale;
import java.util.Optional;
import java.util.Set;

/**
 * The file types a document attachment may be. Anything else (SVG, HTML, GIF, Office files,
 * archives…) is refused when the upload starts and again by the bytes on confirm.
 */
public enum AttachmentType {
    PNG("image/png", "png", Set.of("png")),
    JPEG("image/jpeg", "jpg", Set.of("jpg", "jpeg")),
    WEBP("image/webp", "webp", Set.of("webp")),
    PDF("application/pdf", "pdf", Set.of("pdf"));

    public final String mimeType;
    /** The extension a downloaded file gets if its name doesn't already end in one of {@link #extensions}. */
    public final String extension;
    public final Set<String> extensions;

    AttachmentType(String mimeType, String extension, Set<String> extensions) {
        this.mimeType = mimeType;
        this.extension = extension;
        this.extensions = extensions;
    }

    public boolean isImage() {
        return this != PDF;
    }

    public static Optional<AttachmentType> fromMimeType(String mime) {
        if (mime == null) return Optional.empty();
        String m = mime.trim().toLowerCase(Locale.ROOT);
        for (AttachmentType t : values()) if (t.mimeType.equals(m)) return Optional.of(t);
        return Optional.empty();
    }
}
