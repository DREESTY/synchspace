package com.syncspace.file.attachment;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.Locale;

/**
 * Display names for uploaded files. A name is only ever shown and offered as the download name:
 * storage keys are random and never contain it. Still, it is cleaned so it can't mislead or break
 * anything that shows or saves it:
 * <ul>
 *   <li>only the last path segment is kept ({@code ../../etc/passwd} → {@code passwd});</li>
 *   <li>control, format and bidi-override characters are removed (no {@code invoice‮fdp.exe}),
 *       as are characters Windows forbids in names ({@code <>:"/\|?*});</li>
 *   <li>leading dots and trailing dots or spaces are trimmed; Unicode is NFC-normalised;</li>
 *   <li>at most 200 characters (code points), keeping the extension;</li>
 *   <li>the name always ends in an extension of the detected type ({@code report.exe} with PDF
 *       bytes → {@code report.exe.pdf}), so a download can't open as something else.</li>
 * </ul>
 */
public final class FileNames {

    public static final int MAX_LENGTH = 200;

    private FileNames() {}

    public static String sanitize(String raw, AttachmentType type) {
        String name = raw == null ? "" : Normalizer.normalize(raw, Normalizer.Form.NFC);
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        StringBuilder b = new StringBuilder(name.length());
        name.codePoints().forEach(cp -> {
            if (Character.isWhitespace(cp) || Character.isSpaceChar(cp)) { // tabs, newlines, NBSP… → one space
                b.append(' ');
                return;
            }
            int t = Character.getType(cp);
            boolean drop = t == Character.CONTROL || t == Character.FORMAT || t == Character.UNASSIGNED
                    || t == Character.PRIVATE_USE || t == Character.SURROGATE || t == Character.LINE_SEPARATOR
                    || t == Character.PARAGRAPH_SEPARATOR || "<>:\"/\\|?*".indexOf(cp) >= 0;
            if (!drop) b.appendCodePoint(cp);
        });
        name = b.toString().replaceAll(" {2,}", " ").strip();
        name = name.replaceAll("^\\.+", "").replaceAll("[. ]+$", "");

        String ext = extensionOf(name); // as written (case kept)
        if (ext == null || !type.extensions.contains(ext.toLowerCase(Locale.ROOT))) {
            name = name + "." + type.extension;
            ext = type.extension;
        }
        String base = name.substring(0, name.length() - ext.length() - 1).strip();
        if (base.isEmpty()) base = type.isImage() ? "image" : "document";
        int maxBase = MAX_LENGTH - ext.length() - 1;
        if (base.codePointCount(0, base.length()) > maxBase) {
            base = base.substring(0, base.offsetByCodePoints(0, maxBase)).strip();
        }
        return base + "." + ext;
    }

    /** A {@code Content-Disposition} value: ASCII fallback plus the exact name per RFC 6266/5987. */
    public static String contentDisposition(String type, String filename) {
        String ascii = filename.codePoints()
                .mapToObj(cp -> cp >= 0x20 && cp < 0x7f && cp != '"' && cp != '\\' && cp != '%'
                        ? String.valueOf((char) cp) : "_")
                .reduce("", String::concat);
        String encoded = URLEncoder.encode(filename, StandardCharsets.UTF_8).replace("+", "%20");
        return type + "; filename=\"" + ascii + "\"; filename*=UTF-8''" + encoded;
    }

    private static String extensionOf(String name) {
        int dot = name.lastIndexOf('.');
        if (dot <= 0 || dot == name.length() - 1) return null;
        return name.substring(dot + 1);
    }
}
