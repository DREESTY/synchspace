package com.syncspace.notification.email;

public interface EmailSender {

    void send(EmailMessage message) throws Exception;
}
