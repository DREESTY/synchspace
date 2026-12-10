package com.syncspace.workspace.service;

import com.syncspace.file.image.ImageInspector.Format;
import java.util.UUID;

/** Object keys are server-generated ({@code ws/{id}/avatar/{uuid}.{ext}}), never user file names. */
final class AvatarKeys {

    private AvatarKeys() {}

    static String newKey(UUID workspaceId, UUID uploadId, Format format) {
        return "ws/" + workspaceId + "/avatar/" + uploadId + "." + extension(format);
    }

    static String extension(Format f) {
        return switch (f) {
            case PNG -> "png";
            case JPEG -> "jpg";
            case WEBP -> "webp";
        };
    }

    static String contentTypeOf(String key) {
        if (key.endsWith(".png")) return Format.PNG.mimeType;
        if (key.endsWith(".jpg")) return Format.JPEG.mimeType;
        if (key.endsWith(".webp")) return Format.WEBP.mimeType;
        return "application/octet-stream";
    }
}
