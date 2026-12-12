package com.syncspace.file.image;

import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Iterator;
import java.util.Optional;
import javax.imageio.ImageIO;
import javax.imageio.ImageReadParam;
import javax.imageio.ImageReader;
import javax.imageio.stream.ImageInputStream;

/**
 * Identifies an image by its bytes (never by file name or declared MIME type) and checks it is a
 * well-formed PNG, JPEG or WebP of sane dimensions. Dimensions are read from the header before
 * any full decode, so a tiny file claiming a huge canvas (decompression bomb) is rejected early.
 */
public final class ImageInspector {

    public enum Format {
        PNG("image/png"), JPEG("image/jpeg"), WEBP("image/webp");

        public final String mimeType;

        Format(String mimeType) {
            this.mimeType = mimeType;
        }

        public static Optional<Format> fromMimeType(String mime) {
            for (Format f : values()) if (f.mimeType.equalsIgnoreCase(mime)) return Optional.of(f);
            return Optional.empty();
        }
    }

    public record Inspection(Format format, int width, int height) {}

    public static final class InvalidImageException extends Exception {
        public InvalidImageException(String message) {
            super(message);
        }
    }

    private final int minSide;
    private final int maxSide;

    public ImageInspector(int minSide, int maxSide) {
        this.minSide = minSide;
        this.maxSide = maxSide;
    }

    public Inspection inspect(byte[] data) throws InvalidImageException {
        Format format = sniff(data).orElseThrow(() -> new InvalidImageException("Not a PNG, JPEG or WebP image."));
        if (format == Format.WEBP) parseWebp(data); // container + header sanity before decoding
        Inspection result = decodeWithImageIo(data, format);
        if (result.width() < minSide || result.height() < minSide) {
            throw new InvalidImageException("Image must be at least " + minSide + "×" + minSide + " pixels.");
        }
        return result;
    }

    static Optional<Format> sniff(byte[] d) {
        if (d.length >= 8 && (d[0] & 0xff) == 0x89 && d[1] == 'P' && d[2] == 'N' && d[3] == 'G'
                && d[4] == 0x0d && d[5] == 0x0a && d[6] == 0x1a && d[7] == 0x0a) return Optional.of(Format.PNG);
        if (d.length >= 3 && (d[0] & 0xff) == 0xff && (d[1] & 0xff) == 0xd8 && (d[2] & 0xff) == 0xff) {
            return Optional.of(Format.JPEG);
        }
        if (d.length >= 16 && d[0] == 'R' && d[1] == 'I' && d[2] == 'F' && d[3] == 'F'
                && d[8] == 'W' && d[9] == 'E' && d[10] == 'B' && d[11] == 'P') return Optional.of(Format.WEBP);
        return Optional.empty();
    }

    private Inspection decodeWithImageIo(byte[] data, Format format) throws InvalidImageException {
        try (ImageInputStream in = ImageIO.createImageInputStream(new ByteArrayInputStream(data))) {
            Iterator<ImageReader> readers = ImageIO.getImageReaders(in);
            if (!readers.hasNext()) throw new InvalidImageException("Unreadable image.");
            ImageReader reader = readers.next();
            try {
                reader.setInput(in, true, true);
                int w = reader.getWidth(0);
                int h = reader.getHeight(0);
                checkMax(w, h);
                // Full decode: truncated or corrupt data fails here. Large images (beyond what an
                // avatar may be) are decoded subsampled: every byte is still read and checked, but
                // the pixel buffer stays bounded (~64 MB), whatever maxSide allows.
                int step = subsampling(w, h);
                ImageReadParam param = reader.getDefaultReadParam();
                if (step > 1) param.setSourceSubsampling(step, step, 0, 0);
                BufferedImage img = reader.read(0, param);
                if (img == null || img.getWidth() != ceilDiv(w, step) || img.getHeight() != ceilDiv(h, step)) {
                    throw new InvalidImageException("Unreadable image.");
                }
                return new Inspection(format, w, h);
            } finally {
                reader.dispose();
            }
        } catch (InvalidImageException e) {
            throw e;
        } catch (IOException | RuntimeException e) {
            throw new InvalidImageException("The image is damaged or not a valid " + format + " file.");
        }
    }

    /**
     * Cheap structural check before the full decode (TwelveMonkeys' WebP reader): the RIFF size
     * must match the data, and the first chunk must be VP8, VP8L or VP8X with a valid header and
     * dimensions within bounds.
     */
    private Inspection parseWebp(byte[] d) throws InvalidImageException {
        ByteBuffer b = ByteBuffer.wrap(d).order(ByteOrder.LITTLE_ENDIAN);
        long riffSize = Integer.toUnsignedLong(b.getInt(4));
        if (riffSize + 8 != d.length || d.length < 30) throw new InvalidImageException("The WebP file is damaged.");
        String chunk = new String(d, 12, 4, java.nio.charset.StandardCharsets.US_ASCII);
        long chunkSize = Integer.toUnsignedLong(b.getInt(16));
        if (chunkSize + 20 > d.length) throw new InvalidImageException("The WebP file is damaged.");
        int w;
        int h;
        switch (chunk) {
            case "VP8 " -> {
                // frame tag (3 bytes), start code 9d 01 2a, then 14-bit width/height
                if ((d[23] & 0xff) != 0x9d || (d[24] & 0xff) != 0x01 || (d[25] & 0xff) != 0x2a) {
                    throw new InvalidImageException("The WebP file is damaged.");
                }
                w = b.getShort(26) & 0x3fff;
                h = b.getShort(28) & 0x3fff;
            }
            case "VP8L" -> {
                if ((d[20] & 0xff) != 0x2f) throw new InvalidImageException("The WebP file is damaged.");
                int bits = b.getInt(21);
                w = (bits & 0x3fff) + 1;
                h = ((bits >>> 14) & 0x3fff) + 1;
            }
            case "VP8X" -> {
                w = 1 + ((d[24] & 0xff) | (d[25] & 0xff) << 8 | (d[26] & 0xff) << 16);
                h = 1 + ((d[27] & 0xff) | (d[28] & 0xff) << 8 | (d[29] & 0xff) << 16);
            }
            default -> throw new InvalidImageException("The WebP file is damaged.");
        }
        checkMax(w, h);
        return new Inspection(Format.WEBP, w, h);
    }

    /** Most pixels decoded at full resolution (4096×4096, the avatar limit: avatars are never subsampled). */
    static final long MAX_DECODED_PIXELS = 4096L * 4096L;

    static int subsampling(int w, int h) {
        int step = 1;
        while ((long) ceilDiv(w, step) * ceilDiv(h, step) > MAX_DECODED_PIXELS) step++;
        return step;
    }

    private static int ceilDiv(int a, int b) {
        return (a + b - 1) / b;
    }

    private void checkMax(int w, int h) throws InvalidImageException {
        if (w <= 0 || h <= 0 || w > maxSide || h > maxSide) {
            throw new InvalidImageException("Image must be at most " + maxSide + "×" + maxSide + " pixels.");
        }
    }
}
