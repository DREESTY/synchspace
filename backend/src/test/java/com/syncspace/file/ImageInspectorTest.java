package com.syncspace.file;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.file.image.ImageInspector;
import com.syncspace.file.image.ImageInspector.Format;
import com.syncspace.file.image.ImageInspector.InvalidImageException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class ImageInspectorTest {

    private final ImageInspector inspector = new ImageInspector(16, 4096);

    static byte[] fixture(String name) {
        try (InputStream in = ImageInspectorTest.class.getResourceAsStream("/images/" + name)) {
            return in.readAllBytes();
        } catch (IOException | NullPointerException e) {
            throw new IllegalStateException("missing fixture " + name, e);
        }
    }

    @ParameterizedTest
    @CsvSource({"avatar.png,PNG", "avatar.jpg,JPEG", "avatar-lossy.webp,WEBP", "avatar-lossless.webp,WEBP"})
    void acceptsRealImagesAndReadsDimensions(String file, Format format) throws Exception {
        var r = inspector.inspect(fixture(file));
        assertThat(r.format()).isEqualTo(format);
        assertThat(r.width()).isEqualTo(64);
        assertThat(r.height()).isEqualTo(48);
    }

    @Test
    void rejectsNonImagesWhateverTheyClaimToBe() {
        assertThatThrownBy(() -> inspector.inspect("<svg onload=alert(1)>".getBytes(StandardCharsets.UTF_8)))
                .isInstanceOf(InvalidImageException.class);
        assertThatThrownBy(() -> inspector.inspect("GIF89a....".getBytes(StandardCharsets.US_ASCII)))
                .isInstanceOf(InvalidImageException.class);
        assertThatThrownBy(() -> inspector.inspect(new byte[0])).isInstanceOf(InvalidImageException.class);
    }

    @Test
    void rejectsPolyglotWithImageMagicButGarbageBody() {
        byte[] png = fixture("avatar.png");
        byte[] fake = Arrays.copyOf(png, 40); // valid signature + start of IHDR, then nothing
        assertThatThrownBy(() -> inspector.inspect(fake)).isInstanceOf(InvalidImageException.class);
        byte[] jpegish = {(byte) 0xff, (byte) 0xd8, (byte) 0xff, 'h', 'e', 'l', 'l', 'o'};
        assertThatThrownBy(() -> inspector.inspect(jpegish)).isInstanceOf(InvalidImageException.class);
    }

    @Test
    void rejectsTruncatedWebpEvenWithConsistentHeader() {
        assertThatThrownBy(() -> inspector.inspect(fixture("truncated.webp"))).isInstanceOf(InvalidImageException.class);
    }

    @Test
    void rejectsWebpWhoseRiffSizeDoesNotMatch() {
        byte[] d = fixture("avatar-lossy.webp");
        byte[] padded = Arrays.copyOf(d, d.length + 100);
        assertThatThrownBy(() -> inspector.inspect(padded)).isInstanceOf(InvalidImageException.class);
    }

    @Test
    void enforcesMinimumAndMaximumDimensions() {
        assertThatThrownBy(() -> inspector.inspect(fixture("tiny.png")))
                .isInstanceOf(InvalidImageException.class).hasMessageContaining("at least 16");
        ImageInspector strict = new ImageInspector(16, 32);
        assertThatThrownBy(() -> strict.inspect(fixture("avatar.png")))
                .isInstanceOf(InvalidImageException.class).hasMessageContaining("at most 32");
        assertThatThrownBy(() -> strict.inspect(fixture("avatar-lossless.webp")))
                .isInstanceOf(InvalidImageException.class).hasMessageContaining("at most 32");
    }

    @Test
    void pngClaimingAHugeCanvasIsRejectedBeforeDecoding() {
        byte[] png = fixture("avatar.png").clone();
        // IHDR width/height live at bytes 16..23 (big-endian). Claim 100000×100000.
        png[16] = 0; png[17] = 1; png[18] = (byte) 0x86; png[19] = (byte) 0xa0;
        png[20] = 0; png[21] = 1; png[22] = (byte) 0x86; png[23] = (byte) 0xa0;
        assertThatThrownBy(() -> inspector.inspect(png)).isInstanceOf(InvalidImageException.class);
    }
}
