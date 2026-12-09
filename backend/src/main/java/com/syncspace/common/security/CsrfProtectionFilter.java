package com.syncspace.common.security;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.common.web.ProblemResponses;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.List;
import java.util.Set;
import org.springframework.http.HttpStatus;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * CSRF protection for the only cookie-authenticated endpoints (refresh, logout): requires an
 * allow-listed {@code Origin} AND a double-submit token ({@code X-CSRF-Token} header equal to the
 * {@code ss_csrf} cookie). Everything else authenticates with a bearer header browsers never
 * attach automatically, so it needs no CSRF token.
 */
public class CsrfProtectionFilter extends OncePerRequestFilter {

    public static final String COOKIE = "ss_csrf";
    public static final String HEADER = "X-CSRF-Token";
    public static final Set<String> PROTECTED_PATHS = Set.of("/api/v1/auth/refresh", "/api/v1/auth/logout");

    private final List<String> allowedOrigins;
    private final ObjectMapper mapper;

    public CsrfProtectionFilter(List<String> allowedOrigins, ObjectMapper mapper) {
        this.allowedOrigins = allowedOrigins;
        this.mapper = mapper;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !PROTECTED_PATHS.contains(request.getRequestURI());
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String origin = request.getHeader("Origin");
        boolean originOk = origin != null && allowedOrigins.contains(origin);
        String header = request.getHeader(HEADER);
        String cookie = cookieValue(request);
        boolean tokenOk = header != null && !header.isBlank() && SecureTokens.constantTimeEquals(header, cookie);
        if (!originOk || !tokenOk) {
            ProblemResponses.write(response, mapper, HttpStatus.FORBIDDEN, "CSRF_FAILED",
                    "The request could not be verified. Please reload the page and try again.");
            return;
        }
        chain.doFilter(request, response);
    }

    private static String cookieValue(HttpServletRequest request) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) return null;
        for (Cookie c : cookies) {
            if (COOKIE.equals(c.getName())) return c.getValue();
        }
        return null;
    }
}
