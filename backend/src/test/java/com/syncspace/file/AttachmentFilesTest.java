package com.syncspace.file;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.file.attachment.AttachmentInspector;
import com.syncspace.file.attachment.AttachmentInspector.InvalidFileException;
import com.syncspace.file.attachment.AttachmentType;
import com.syncspace.file.attachment.FileNames;
import com.syncspace.file.image.ImageInspector;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

/** Attachment type detection by bytes, and file-name sanitising. */
class AttachmentFilesTest {

    private final AttachmentInspector inspector = new AttachmentInspector(8192);

    static byte[] resource(String path) {
        try (InputStream in = AttachmentFilesTest.class.getResourceAsStream(path)) {
            return in.readAllBytes();
        } catch (IOException | NullPointerException e) {
            throw new IllegalStateException("missing fixture " + path, e);
        }
    }

    @ParameterizedTest
    @CsvSource({"/images/avatar.png,PNG", "/images/avatar.jpg,JPEG", "/images/avatar-lossy.webp,WEBP",
            "/images/tiny.png,PNG", "/files/sample.pdf,PDF"})
    void identifiesAllowedTypesByTheirBytes(String path, AttachmentType type) throws Exception {
        var r = inspector.inspect(resource(path));
        assertThat(r.type()).isEqualTo(type);
        assertThat(r.width() == null).isEqualTo(type == AttachmentType.PDF);
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "<!doctype html><script>alert(1)</script>",
            "<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"alert(1)\"/>",
            "GIF89a\u0001\u0000\u0001\u0000",
            "PK\u0003\u0004 zip archive",
            "MZ executable",
            "   %PDF-1.4 leading spaces are not a PDF header",
            "%PDF-9.9 unknown version\n%%EOF"})
    void refusesEverythingElse(String content) {
        assertThatThrownBy(() -> inspector.inspect(content.getBytes(StandardCharsets.ISO_8859_1)))
                .isInstanceOf(InvalidFileException.class);
    }

    @Test
    void refusesTruncatedFilesOfAllowedTypes() {
        byte[] pdf = resource("/files/sample.pdf");
        assertThatThrownBy(() -> inspector.inspect(Arrays.copyOf(pdf, pdf.length - 20)))
                .isInstanceOf(InvalidFileException.class).hasMessageContaining("PDF");
        byte[] png = resource("/images/avatar.png");
        assertThatThrownBy(() -> inspector.inspect(Arrays.copyOf(png, png.length / 2)))
                .isInstanceOf(InvalidFileException.class);
        assertThatThrownBy(() -> inspector.inspect(resource("/images/truncated.webp")))
                .isInstanceOf(InvalidFileException.class);
    }

    @Test
    void anHtmlPageAfterAnImageSignatureIsNotAnImage() {
        byte[] polyglot = ("\u0089PNG\r\n\u001a\n<html><script>alert(1)</script></html>")
                .getBytes(StandardCharsets.ISO_8859_1);
        assertThatThrownBy(() -> inspector.inspect(polyglot)).isInstanceOf(InvalidFileException.class);
    }

    @Test
    void largeImagesAreFullyCheckedWithABoundedPixelBuffer() throws Exception {
        BufferedImage big = new BufferedImage(6000, 5000, BufferedImage.TYPE_BYTE_BINARY);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(big, "png", out);
        var r = inspector.inspect(out.toByteArray());
        assertThat(r.width()).isEqualTo(6000);
        assertThat(r.height()).isEqualTo(5000);
        byte[] cut = Arrays.copyOf(out.toByteArray(), out.size() - 40);
        assertThatThrownBy(() -> inspector.inspect(cut)).isInstanceOf(InvalidFileException.class);
        // Larger than allowed: refused from the header, before decoding.
        BufferedImage huge = new BufferedImage(9000, 10, BufferedImage.TYPE_BYTE_BINARY);
        ByteArrayOutputStream h = new ByteArrayOutputStream();
        ImageIO.write(huge, "png", h);
        assertThatThrownBy(() -> inspector.inspect(h.toByteArray())).hasMessageContaining("8192");
    }

    @Test
    void avatarsAreNeverSubsampled() throws Exception {
        // The avatar limit is 4096×4096: exactly the full-resolution budget.
        BufferedImage img = new BufferedImage(4096, 4096, BufferedImage.TYPE_BYTE_BINARY);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(img, "png", out);
        assertThat(new ImageInspector(16, 4096).inspect(out.toByteArray()).width()).isEqualTo(4096);
    }

    @ParameterizedTest
    @CsvSource(delimiter = '|', value = {
            "photo.png|PNG|photo.png",
            "Photo.JPEG|JPEG|Photo.JPEG",
            "../../etc/passwd|PNG|passwd.png",
            "..\\..\\windows\\system32\\evil.pdf|PDF|evil.pdf",
            "C:\\Users\\me\\Desktop\\scan.pdf|PDF|scan.pdf",
            "report.exe|PDF|report.exe.pdf",
            "invoice\u202Efdp.exe|PDF|invoicefdp.exe.pdf",
            "...hidden.png|PNG|hidden.png",
            "trailing.pdf. . .|PDF|trailing.pdf",
            ".png|PNG|png.png",
            "|PNG|image.png",
            "   |PDF|document.pdf",
            "日本語の資料.pdf|PDF|日本語の資料.pdf"})
    void sanitisesFileNames(String raw, AttachmentType type, String expected) {
        assertThat(FileNames.sanitize(raw, type)).isEqualTo(expected);
    }

    @Test
    void dropsControlAndReservedCharacters() {
        assertThat(FileNames.sanitize("line\nbreak\ttab.png", AttachmentType.PNG)).isEqualTo("line break tab.png");
        assertThat(FileNames.sanitize("a<b>c:d\"e|f?g*h.webp", AttachmentType.WEBP)).isEqualTo("abcdefgh.webp");
        assertThat(FileNames.sanitize("nul\u0000byte.pdf", AttachmentType.PDF)).isEqualTo("nulbyte.pdf");
        assertThat(FileNames.sanitize("zero\u200Bwidth.pdf", AttachmentType.PDF)).isEqualTo("zerowidth.pdf");
    }

    @Test
    void capsLengthAndKeepsTheExtension() {
        String name = FileNames.sanitize("x".repeat(500) + ".pdf", AttachmentType.PDF);
        assertThat(name).hasSize(FileNames.MAX_LENGTH).endsWith(".pdf");
        String emoji = FileNames.sanitize("😀".repeat(300) + ".png", AttachmentType.PNG);
        assertThat(emoji.codePointCount(0, emoji.length())).isEqualTo(FileNames.MAX_LENGTH);
        assertThat(emoji).endsWith(".png");
    }

    @Test
    void contentDispositionIsSafeForAnyName() {
        assertThat(FileNames.contentDisposition("attachment", "Q3 \"final\" 100%.pdf"))
                .isEqualTo("attachment; filename=\"Q3 _final_ 100_.pdf\"; filename*=UTF-8''Q3%20%22final%22%20100%25.pdf");
        assertThat(FileNames.contentDisposition("inline", "résumé.pdf"))
                .isEqualTo("inline; filename=\"r_sum_.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf");
    }
}
