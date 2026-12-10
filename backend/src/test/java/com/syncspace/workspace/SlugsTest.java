package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.workspace.access.Slugs;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

class SlugsTest {

    @ParameterizedTest
    @CsvSource(delimiter = '|', value = {
        "Acme Corp|acme-corp",
        "  Ünïcode  Café ! |unicode-cafe",
        "Team___42|team-42",
        "a|a-workspace",
        "Settings|settings-workspace",
        "日本語|my-workspace",
        "---|my-workspace"})
    void derivesValidSlugsFromNames(String name, String expected) {
        String slug = Slugs.fromName(name);
        assertThat(slug).isEqualTo(expected);
        assertThat(Slugs.isValid(slug)).isTrue();
    }

    @Test
    void longNamesLeaveRoomForASuffix() {
        String slug = Slugs.fromName("x".repeat(200));
        assertThat(slug).hasSize(Slugs.MAX - 4);
        assertThat(Slugs.isValid(Slugs.withSuffix(slug, 999))).isTrue();
        assertThat(Slugs.withSuffix(slug, 999)).hasSizeLessThanOrEqualTo(Slugs.MAX);
    }

    @Test
    void suffixes() {
        assertThat(Slugs.withSuffix("acme", 1)).isEqualTo("acme");
        assertThat(Slugs.withSuffix("acme", 2)).isEqualTo("acme-2");
        assertThat(Slugs.withSuffix("a".repeat(48), 12)).hasSize(48).endsWith("-12");
    }

    @ParameterizedTest
    @ValueSource(strings = {"ab", "-abc", "abc-", "a--b", "ABC", "has space", "api", "invite", "new", "app", "émoji"})
    void rejectsInvalidSlugs(String slug) {
        assertThat(Slugs.isValid(slug)).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"abc", "acme-corp", "team-42", "0x1"})
    void acceptsValidSlugs(String slug) {
        assertThat(Slugs.isValid(slug)).isTrue();
    }

    @Test
    void rejectsTooLong() {
        assertThat(Slugs.isValid("a".repeat(49))).isFalse();
        assertThat(Slugs.isValid("a".repeat(48))).isTrue();
    }
}
