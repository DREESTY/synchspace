package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.document.domain.Positions;
import java.util.ArrayList;
import java.util.List;
import java.util.Random;
import org.junit.jupiter.api.Test;

class PositionsTest {

    @Test
    void firstKeyIsValidAndLeavesRoomOnBothSides() {
        String first = Positions.first();
        assertThat(Positions.isValid(first)).isTrue();
        assertThat(Positions.between(null, first)).isLessThan(first);
        assertThat(Positions.between(first, null)).isGreaterThan(first);
    }

    @Test
    void betweenIsStrictlyBetween() {
        String[][] pairs = {{"1", "2"}, {"1", "12"}, {"1V", "2"}, {"z", null}, {null, "1"}, {null, "01"}, {"a", "b"},
                {"Zz", "a"}, {"9", "A"}, {"y", "z"}, {"1", "1000001"}};
        for (String[] p : pairs) {
            String k = Positions.between(p[0], p[1]);
            assertThat(Positions.isValid(k)).as(String.join(",", String.valueOf(p[0]), String.valueOf(p[1]))).isTrue();
            if (p[0] != null) assertThat(k).isGreaterThan(p[0]);
            if (p[1] != null) assertThat(k).isLessThan(p[1]);
        }
    }

    /** Random inserts anywhere in a list keep it strictly ordered, with valid and unique keys. */
    @Test
    void randomInsertionsStayOrdered() {
        Random random = new Random(20261211L);
        List<String> keys = new ArrayList<>();
        for (int i = 0; i < 2_000; i++) {
            int at = random.nextInt(keys.size() + 1);
            String before = at == 0 ? null : keys.get(at - 1);
            String after = at == keys.size() ? null : keys.get(at);
            keys.add(at, Positions.between(before, after));
        }
        for (int i = 1; i < keys.size(); i++) assertThat(keys.get(i - 1)).isLessThan(keys.get(i));
        assertThat(keys).allMatch(Positions::isValid);
    }

    @Test
    void appendingAndPrependingStaysShort() {
        String last = Positions.first();
        String head = last;
        for (int i = 0; i < 500; i++) {
            last = Positions.between(last, null);
            head = Positions.between(null, head);
        }
        assertThat(last.length()).isLessThanOrEqualTo(20);
        assertThat(head.length()).isLessThanOrEqualTo(20);
    }

    @Test
    void rejectsInvalidInputAndRefusesToGrowPastTheLimit() {
        assertThat(Positions.isValid("")).isFalse();
        assertThat(Positions.isValid("10")).isFalse(); // trailing zero
        assertThat(Positions.isValid("a-b")).isFalse();
        assertThat(Positions.isValid("1".repeat(Positions.MAX_LENGTH + 1))).isFalse();
        assertThatThrownBy(() -> Positions.between("b", "a")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> Positions.between("a", "a")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> Positions.between("a0", null)).isInstanceOf(IllegalArgumentException.class);
        // Repeatedly inserting just after the same key grows it; the limit forces a rebalance.
        String a = "1";
        String b = "2";
        assertThatThrownBy(() -> {
            String hi = b;
            for (int i = 0; i < 10_000; i++) hi = Positions.between(a, hi);
        }).isInstanceOf(IllegalStateException.class).hasMessageContaining("rebalance");
    }
}
