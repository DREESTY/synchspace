package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.common.id.Ids;
import com.syncspace.document.domain.Document;
import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentPermission;
import com.syncspace.document.domain.DocumentTree;
import com.syncspace.document.domain.DocumentTree.MoveRefusal;
import com.syncspace.document.domain.DocumentVisibility;
import com.syncspace.document.domain.Positions;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class DocumentDomainTest {

    private static final Instant NOW = Instant.parse("2026-12-11T10:00:00Z");
    private static final UUID WS = Ids.newId();
    private static final UUID USER = Ids.newId();

    private static Document doc(UUID parent) {
        return Document.create(Ids.newId(), WS, parent, USER, "  Notes  ", DocumentVisibility.WORKSPACE, false,
                Positions.first(), NOW);
    }

    @Test
    void createNormalizesAndRecordsTheCreator() {
        Document d = doc(null);
        assertThat(d.getTitle()).isEqualTo("Notes");
        assertThat(d.getOwnerId()).isEqualTo(USER);
        assertThat(d.getCreatedBy()).isEqualTo(USER);
        assertThat(d.getLastEditorId()).isEqualTo(USER);
        assertThat(d.isInTrash()).isFalse();
        assertThat(d.facts().visibility()).isEqualTo(DocumentVisibility.WORKSPACE);
        assertThat(Document.create(Ids.newId(), WS, null, USER, null, DocumentVisibility.PRIVATE, false, "V", NOW)
                .getTitle()).isEmpty();
    }

    @Test
    void createRejectsBrokenInvariants() {
        UUID v4 = UUID.randomUUID();
        assertThatThrownBy(() -> Document.create(v4, WS, null, USER, "x", DocumentVisibility.WORKSPACE, false, "V", NOW))
                .hasMessageContaining("UUIDv7");
        UUID id = Ids.newId();
        assertThatThrownBy(() -> Document.create(id, WS, id, USER, "x", DocumentVisibility.WORKSPACE, false, "V", NOW))
                .hasMessageContaining("own parent");
        assertThatThrownBy(() -> Document.create(Ids.newId(), WS, Ids.newId(), USER, "x", DocumentVisibility.WORKSPACE,
                true, "V", NOW)).hasMessageContaining("templates");
        assertThatThrownBy(() -> Document.create(Ids.newId(), WS, null, USER, "x".repeat(201),
                DocumentVisibility.WORKSPACE, false, "V", NOW)).hasMessageContaining("title");
        assertThatThrownBy(() -> Document.create(Ids.newId(), WS, null, USER, "x", DocumentVisibility.WORKSPACE, false,
                "V0", NOW)).hasMessageContaining("position");
    }

    @Test
    void trashAndRestoreAreAllOrNothing() {
        Document d = doc(null);
        UUID by = Ids.newId();
        d.trash(d.getId(), by, NOW, Duration.ofDays(30));
        assertThat(d.isInTrash()).isTrue();
        assertThat(d.facts().inTrash()).isTrue();
        assertThat(d.getDeletedBy()).isEqualTo(by);
        assertThat(d.getTrashRootId()).isEqualTo(d.getId());
        assertThat(d.getPurgeAfter()).isEqualTo(NOW.plus(Duration.ofDays(30)));
        // Nothing changes a trashed document except restoring it.
        assertThatThrownBy(() -> d.rename("x", USER, NOW)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> d.moveTo(null, "V", USER, NOW)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> d.changeVisibility(DocumentVisibility.PRIVATE, USER, NOW))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> d.trash(d.getId(), by, NOW, Duration.ofDays(30))).isInstanceOf(IllegalStateException.class);
        d.restore(NOW.plusSeconds(5));
        assertThat(d.isInTrash()).isFalse();
        assertThat(d.getDeletedBy()).isNull();
        assertThat(d.getPurgeAfter()).isNull();
        assertThat(d.getTrashRootId()).isNull();
        assertThatThrownBy(() -> d.restore(NOW)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> d.trash(d.getId(), by, NOW, Duration.ZERO)).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void editsRecordTheEditor() {
        Document d = doc(null);
        UUID editor = Ids.newId();
        d.rename(" Plan ", editor, NOW.plusSeconds(1));
        assertThat(d.getTitle()).isEqualTo("Plan");
        assertThat(d.getLastEditorId()).isEqualTo(editor);
        d.changeIcon("  ", editor, NOW);
        assertThat(d.getIconEmoji()).isNull();
        d.changeIcon("📝", editor, NOW);
        assertThat(d.getIconEmoji()).isEqualTo("📝");
        assertThatThrownBy(() -> d.moveTo(d.getId(), "V", editor, NOW)).hasMessageContaining("own parent");
    }

    @Test
    void grantsCarryOnlyGrantableLevels() {
        DocumentPermission p = DocumentPermission.grant(WS, Ids.newId(), Ids.newId(), DocumentAccess.COMMENT, USER, NOW);
        assertThat(p.getAccess()).isEqualTo(DocumentAccess.COMMENT);
        p.change(DocumentAccess.EDIT, USER, NOW);
        assertThat(p.getAccess()).isEqualTo(DocumentAccess.EDIT);
        for (DocumentAccess bad : new DocumentAccess[] {DocumentAccess.NONE, DocumentAccess.MANAGE, null}) {
            assertThatThrownBy(() -> DocumentPermission.grant(WS, Ids.newId(), Ids.newId(), bad, USER, NOW))
                    .isInstanceOf(IllegalArgumentException.class);
            assertThatThrownBy(() -> p.change(bad, USER, NOW)).isInstanceOf(IllegalArgumentException.class);
        }
    }

    @Test
    void moveRefusals() {
        UUID a = Ids.newId();
        UUID b = Ids.newId();
        UUID c = Ids.newId();
        assertThat(DocumentTree.moveRefusal(a, null, List.of(), 0)).isEmpty();
        assertThat(DocumentTree.moveRefusal(a, a, List.of(), 0)).contains(MoveRefusal.CYCLE);
        // Moving a under its own grandchild c (c's ancestors: b, a).
        assertThat(DocumentTree.moveRefusal(a, c, List.of(b, a), 0)).contains(MoveRefusal.CYCLE);
        assertThat(DocumentTree.moveRefusal(c, b, List.of(a), 0)).isEmpty();
        // Depth: a parent at depth 9 (8 ancestors) takes a leaf at depth 10, not a subtree.
        List<UUID> eight = java.util.stream.Stream.generate(Ids::newId).limit(8).toList();
        assertThat(DocumentTree.moveRefusal(a, b, eight, 0)).isEmpty();
        assertThat(DocumentTree.moveRefusal(a, b, eight, 1)).contains(MoveRefusal.DEPTH_LIMIT);
        assertThat(DocumentTree.moveRefusal(a, null, List.of(), DocumentTree.MAX_DEPTH - 1)).isEmpty();
        assertThat(DocumentTree.moveRefusal(a, null, List.of(), DocumentTree.MAX_DEPTH)).contains(MoveRefusal.DEPTH_LIMIT);
    }
}
