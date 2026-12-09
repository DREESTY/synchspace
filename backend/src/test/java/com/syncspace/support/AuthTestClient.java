package com.syncspace.support;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;

/** Minimal browser-like HTTP client for auth tests: tracks cookies, origin, client IP. */
public class AuthTestClient {

    public static final String ORIGIN = "http://localhost:3000";

    public record Res(int status, Map<String, Object> body, HttpHeaders headers) {
        public String str(String key) { return body == null ? null : (String) body.get(key); }
        public List<String> setCookies() {
            List<String> v = headers.get(HttpHeaders.SET_COOKIE);
            return v == null ? List.of() : v;
        }
        public String setCookie(String name) {
            return setCookies().stream().filter(c -> c.startsWith(name + "=")).findFirst().orElse(null);
        }
    }

    private final TestRestTemplate http;
    private final ObjectMapper mapper;
    private final String clientIp;
    public final Map<String, String> cookies = new HashMap<>();
    /** When set, sent as X-CSRF-Token instead of the ss_csrf cookie value (simulates a forged header). */
    public String csrfHeaderOverride;

    public AuthTestClient(TestRestTemplate http, ObjectMapper mapper, String clientIp) {
        this.http = http;
        this.mapper = mapper;
        this.clientIp = clientIp;
    }

    public Res post(String path, Object body) {
        return send(HttpMethod.POST, path, body, null, false);
    }

    /** Cookie-authenticated call with Origin + double-submit CSRF header, like the web app. */
    public Res postWithCsrf(String path) {
        return send(HttpMethod.POST, path, null, null, true);
    }

    public Res get(String path, String bearer) {
        return send(HttpMethod.GET, path, null, bearer, false);
    }

    @SuppressWarnings("unchecked")
    public Res send(HttpMethod method, String path, Object body, String bearer, boolean csrf) {
        HttpHeaders h = new HttpHeaders();
        h.setContentType(MediaType.APPLICATION_JSON);
        h.set("X-Forwarded-For", clientIp);
        h.set("User-Agent", "AuthTestClient/1.0");
        if (bearer != null) h.setBearerAuth(bearer);
        if (csrf) {
            h.set("Origin", ORIGIN);
            String token = csrfHeaderOverride != null ? csrfHeaderOverride : cookies.get("ss_csrf");
            if (token != null) h.set("X-CSRF-Token", token);
        }
        List<String> cookieParts = new ArrayList<>();
        cookies.forEach((k, v) -> cookieParts.add(k + "=" + v));
        if (!cookieParts.isEmpty()) h.set(HttpHeaders.COOKIE, String.join("; ", cookieParts));
        try {
            String json = body == null ? null : mapper.writeValueAsString(body);
            ResponseEntity<String> r = http.exchange(path, method, new HttpEntity<>(json, h), String.class);
            Map<String, Object> parsed = r.getBody() == null || r.getBody().isBlank() ? null
                    : mapper.readValue(r.getBody(), Map.class);
            Res res = new Res(r.getStatusCode().value(), parsed, r.getHeaders());
            for (String c : res.setCookies()) {
                String nv = c.split(";", 2)[0];
                String name = nv.substring(0, nv.indexOf('='));
                String value = nv.substring(nv.indexOf('=') + 1);
                if (value.isEmpty() || c.contains("Max-Age=0")) cookies.remove(name);
                else cookies.put(name, value);
            }
            return res;
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static final Pattern TOKEN = Pattern.compile("#token=([A-Za-z0-9_-]+)");

    public static String tokenFrom(String emailText) {
        Matcher m = TOKEN.matcher(emailText);
        if (!m.find()) throw new AssertionError("no token link in email: " + emailText);
        return m.group(1);
    }
}
