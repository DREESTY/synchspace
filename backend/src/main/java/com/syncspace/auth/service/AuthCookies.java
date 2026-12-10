package com.syncspace.auth.service;

import com.syncspace.common.security.CsrfProtectionFilter;
import com.syncspace.common.security.SecureTokens;
import com.syncspace.common.security.SecurityProperties;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.time.Duration;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseCookie;
import org.springframework.stereotype.Component;

/**
 * Refresh cookie {@code ss_rt}: HttpOnly, Secure, SameSite=Lax, scoped to /api/v1/auth so it is
 * sent only to refresh/logout. CSRF cookie {@code ss_csrf}: readable by JS (double-submit), Path=/.
 * Without "remember me" both are session cookies.
 */
@Component
public class AuthCookies {

    public static final String REFRESH = "ss_rt";
    public static final String REFRESH_PATH = "/api/v1/auth";

    private final SecurityProperties props;

    public AuthCookies(SecurityProperties props) {
        this.props = props;
    }

    public void issue(HttpServletResponse response, String refreshToken, boolean rememberMe) {
        Duration maxAge = rememberMe ? props.session().rememberMeTtl() : null;
        add(response, cookie(REFRESH, refreshToken, REFRESH_PATH, true, maxAge));
        add(response, cookie(CsrfProtectionFilter.COOKIE, SecureTokens.newToken(), "/", false, maxAge));
    }

    public void clear(HttpServletResponse response) {
        add(response, cookie(REFRESH, "", REFRESH_PATH, true, Duration.ZERO));
        add(response, cookie(CsrfProtectionFilter.COOKIE, "", "/", false, Duration.ZERO));
    }

    public String readRefresh(HttpServletRequest request) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) return null;
        for (Cookie c : cookies) {
            if (REFRESH.equals(c.getName()) && !c.getValue().isBlank()) return c.getValue();
        }
        return null;
    }

    /** The {@code ss_csrf} cookie value (on refresh/logout already checked against the header). */
    public String readCsrf(HttpServletRequest request) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) return null;
        for (Cookie c : cookies) {
            if (CsrfProtectionFilter.COOKIE.equals(c.getName()) && !c.getValue().isBlank()) return c.getValue();
        }
        return null;
    }

    private ResponseCookie cookie(String name, String value, String path, boolean httpOnly, Duration maxAge) {
        ResponseCookie.ResponseCookieBuilder b = ResponseCookie.from(name, value)
                .path(path)
                .httpOnly(httpOnly)
                .secure(props.cookies().secure())
                .sameSite(props.cookies().sameSite());
        if (maxAge != null) b.maxAge(maxAge);
        return b.build();
    }

    private static void add(HttpServletResponse response, ResponseCookie c) {
        response.addHeader(HttpHeaders.SET_COOKIE, c.toString());
    }
}
