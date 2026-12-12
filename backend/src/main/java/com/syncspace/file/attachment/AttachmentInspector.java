package com.syncspace.file.attachment;

import com.syncspace.file.image.ImageInspector;
import com.syncspace.file.image.ImageInspector.Inspection;
import java.nio.charset.StandardCharsets;

/**
 * Identifies an uploaded attachment by its bytes, never by its name or declared type, and checks it
 * is a well-formed file of that type:
 * <ul>
 *   <li>PNG, JPEG, WebP: signature, then a full decode with bounded dimensions
 *       ({@link ImageInspector}: truncated, corrupt and decompression-bomb images fail);</li>
 *   <li>PDF: starts with {@code %PDF-1.x} or {@code %PDF-2.x} at byte 0 (so the file can't also
 *       start as HTML, SVG or an image) and ends with an {@code %%EOF} marker.</li>
 * </ul>
 * The caller then requires the detected type to equal the declared one. This is a type check, not
 * a malware scan: PDF content (scripts, links, forms) is not inspected or removed.
 */
public final class AttachmentInspector {

    public record Result(AttachmentType type, Integer width, Integer height) {}

    public static final class InvalidFileException extends Exception {
        public InvalidFileException(String message) {
            super(message);
        }
    }

    private final ImageInspector images;

    public AttachmentInspector(int maxImageSide) {
        this.images = new ImageInspector(1, maxImageSide);
    }

    public Result inspect(byte[] data) throws InvalidFileException {
        if (isPdf(data)) {
            if (!hasEofMarker(data)) throw new InvalidFileException("The PDF file is incomplete or damaged.");
            return new Result(AttachmentType.PDF, null, null);
        }
        try {
            Inspection img = images.inspect(data);
            AttachmentType t = switch (img.format()) {
                case PNG -> AttachmentType.PNG;
                case JPEG -> AttachmentType.JPEG;
                case WEBP -> AttachmentType.WEBP;
            };
            return new Result(t, img.width(), img.height());
        } catch (ImageInspector.InvalidImageException e) {
            throw new InvalidFileException(looksLikeImage(data) ? e.getMessage()
                    : "This file isn't a PNG, JPEG or WebP image or a PDF.");
        }
    }

    static boolean isPdf(byte[] d) {
        if (d.length < 8) return false;
        String head = new String(d, 0, 8, StandardCharsets.US_ASCII);
        return head.matches("%PDF-[12]\\.\\d");
    }

    /** {@code %%EOF} within the last 1 KiB, as PDF readers require. */
    static boolean hasEofMarker(byte[] d) {
        int from = Math.max(0, d.length - 1024);
        String tail = new String(d, from, d.length - from, StandardCharsets.ISO_8859_1);
        return tail.contains("%%EOF");
    }

    private static boolean looksLikeImage(byte[] d) {
        return d.length >= 4 && (((d[0] & 0xff) == 0x89 && d[1] == 'P') || ((d[0] & 0xff) == 0xff && (d[1] & 0xff) == 0xd8)
                || (d[0] == 'R' && d[1] == 'I' && d[2] == 'F' && d[3] == 'F'));
    }
}
