package com.syncspace.notification.email;

import jakarta.mail.internet.MimeMessage;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.mail.javamail.JavaMailSender;
import org.springframework.mail.javamail.MimeMessageHelper;
import org.springframework.stereotype.Component;

/** SMTP delivery (Mailpit in development, a transactional provider in production). */
@Component
public class SmtpEmailSender implements EmailSender {

    private final JavaMailSender mail;
    private final String from;

    public SmtpEmailSender(JavaMailSender mail, @Value("${syncspace.mail.from}") String from) {
        this.mail = mail;
        this.from = from;
    }

    @Override
    public void send(EmailMessage message) throws Exception {
        MimeMessage mime = mail.createMimeMessage();
        MimeMessageHelper h = new MimeMessageHelper(mime, true, "UTF-8");
        h.setFrom(from);
        h.setTo(message.to());
        h.setSubject(message.subject());
        h.setText(message.text(), message.html());
        mail.send(mime);
    }
}
