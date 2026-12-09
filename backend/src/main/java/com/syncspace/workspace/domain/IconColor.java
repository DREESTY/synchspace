package com.syncspace.workspace.domain;

import java.util.Locale;

/** Palette for generated workspace icons; mirrors the workspaces_color_chk constraint. */
public enum IconColor {
    SLATE, RED, ORANGE, AMBER, GREEN, TEAL, SKY, INDIGO, VIOLET, PINK;

    public String dbValue() {
        return name().toLowerCase(Locale.ROOT);
    }

    public static IconColor fromDb(String v) {
        return valueOf(v.toUpperCase(Locale.ROOT));
    }
}
