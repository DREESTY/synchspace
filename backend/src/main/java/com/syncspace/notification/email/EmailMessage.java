package com.syncspace.notification.email;

public record EmailMessage(String to, String subject, String text, String html) {}
