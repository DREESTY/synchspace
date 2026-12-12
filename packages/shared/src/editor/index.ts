// The editor schema lives behind its own entry point (`@syncspace/shared/editor`) so packages that
// import the rest of `@syncspace/shared` don't load TipTap.
export * from './attachments.js';
export * from './colors.js';
export * from './content-rules.js';
export * from './templates.js';
export * from './extensions.js';
export * from './links.js';
