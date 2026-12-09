package com.syncspace.common.security;

import jakarta.servlet.http.HttpServletRequest;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.stereotype.Component;

/**
 * Resolves the real client IP and turns identifiers into keyed hashes (HMAC-SHA256), so raw IPs
 * and emails never reach logs, Redis keys or the audit table.
 *
 * <p>{@code X-Forwarded-For} is honoured only when the direct peer is a trusted proxy (the Next.js
 * server in front of the API); the chain is walked right-to-left skipping trusted hops, so a
 * client cannot spoof its address by sending the header itself.
 */
@Component
public class ClientInfo {

    private final List<String> trustedProxies;
    private final SecretKeySpec key;

    public ClientInfo(SecurityProperties props) {
        this.trustedProxies = props.trustedProxies() == null ? List.of() : props.trustedProxies();
        this.key = new SecretKeySpec(props.ipHashSecret().getBytes(StandardCharsets.UTF_8), "HmacSHA256");
    }

    public String clientIp(HttpServletRequest request) {
        String peer = request.getRemoteAddr();
        if (!isTrusted(peer)) return peer;
        String xff = request.getHeader("X-Forwarded-For");
        if (xff == null || xff.isBlank()) return peer;
        String[] hops = xff.split(",");
        for (int i = hops.length - 1; i >= 0; i--) {
            String hop = hops[i].trim();
            if (!hop.isEmpty() && !isTrusted(hop)) return hop;
        }
        return peer;
    }

    public String ipHash(HttpServletRequest request) {
        return hmac("ip:" + clientIp(request));
    }

    public String emailHash(String email) {
        return hmac("email:" + (email == null ? "" : email.trim().toLowerCase(Locale.ROOT)));
    }

    public String userAgent(HttpServletRequest request) {
        String ua = request.getHeader("User-Agent");
        return ua == null ? null : ua.substring(0, Math.min(ua.length(), 512));
    }

    private boolean isTrusted(String addr) {
        if (addr == null) return false;
        String a = addr.startsWith("[") && addr.endsWith("]") ? addr.substring(1, addr.length() - 1) : addr;
        if (a.startsWith("::ffff:")) a = a.substring(7);
        return trustedProxies.contains(a) || ("0:0:0:0:0:0:0:1".equals(a) && trustedProxies.contains("::1"));
    }

    private String hmac(String value) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(key);
            return HexFormat.of().formatHex(mac.doFinal(value.getBytes(StandardCharsets.UTF_8)));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }
}
