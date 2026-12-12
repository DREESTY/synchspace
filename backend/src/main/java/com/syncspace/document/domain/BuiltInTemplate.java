package com.syncspace.document.domain;

import java.util.Arrays;
import java.util.Optional;

/**
 * The built-in templates (Phase 4 M8). Their content lives in {@code packages/shared}
 * ({@code BUILT_IN_TEMPLATES}, ProseMirror JSON) and is written into a new page by the collab
 * server; the backend only needs their stable keys and names. A test checks these keys match the
 * shared ones.
 */
public enum BuiltInTemplate {
    MEETING_NOTES("meeting-notes", "Meeting notes", "Attendees, agenda, notes, decisions and action items."),
    PROJECT_BRIEF("project-brief", "Project brief", "Problem, goals, scope, milestones and risks on one page."),
    DECISION_RECORD("decision-record", "Decision record",
            "Context, options considered, the decision and its consequences."),
    WEEKLY_PLAN("weekly-plan", "Weekly plan", "Priorities, a day-by-day plan and a short review.");

    public final String key;
    public final String title;
    public final String description;

    BuiltInTemplate(String key, String title, String description) {
        this.key = key;
        this.title = title;
        this.description = description;
    }

    public static Optional<BuiltInTemplate> byKey(String key) {
        return Arrays.stream(values()).filter(t -> t.key.equals(key)).findFirst();
    }
}
