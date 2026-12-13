package com.syncspace.collab;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.common.web.ProblemResponses;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Admits a request to {@code /internal/**} only with the collab service token. The comparison is
 * on SHA-256 digests with {@link MessageDigest#isEqual}, so its time does not depend on how much of
 * the token matched. User access tokens are never accepted here.
 */
class ServiceTokenFilter extends OncePerRequestFilter {

    static final String HEADER = "X-Collab-Service-Token";
    static final String ROLE = "COLLAB_SERVICE";

    private final byte[] expected;
    private final ObjectMapper mapper;

    ServiceTokenFilter(String serviceToken, ObjectMapper mapper) {
        this.expected = serviceToken == null || serviceToken.isBlank() ? null : sha256(serviceToken);
        this.mapper = mapper;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String presented = request.getHeader(HEADER);
        if (expected == null || presented == null || !MessageDigest.isEqual(expected, sha256(presented))) {
            ProblemResponses.write(response, mapper, HttpStatus.UNAUTHORIZED, "UNAUTHENTICATED",
                    "Authentication is required.");
            return;
        }
        SecurityContextHolder.getContext().setAuthentication(UsernamePasswordAuthenticationToken.authenticated(
                "collab-service", null, List.of(new SimpleGrantedAuthority("ROLE_" + ROLE))));
        try {
            chain.doFilter(request, response);
        } finally {
            SecurityContextHolder.clearContext();
        }
    }

    private static byte[] sha256(String s) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
