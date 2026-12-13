package com.syncspace.document.domain;

/** Where a new page's initial content comes from (V11 {@code documents.content_source_type}). */
public enum ContentSourceType {
    /** A built-in template, by key. */
    BUILT_IN_TEMPLATE,
    /** A workspace template (a document with {@code is_template}). */
    TEMPLATE,
    /** Another page, copied ("Duplicate", and "Save as template"). */
    DUPLICATE
}
