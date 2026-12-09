package com.syncspace.common.web;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.net.URI;
import org.slf4j.MDC;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ProblemDetail;

/** Builds RFC 9457 bodies outside MVC (security filters) with the same shape as the advice. */
public final class ProblemResponses {

    private static final String TYPE_BASE = "https://syncspace.dev/problems/";

    private ProblemResponses() {}

    public static ProblemDetail problem(HttpStatus status, String code, String detail) {
        ProblemDetail p = ProblemDetail.forStatusAndDetail(status, detail);
        p.setTitle(status.getReasonPhrase());
        p.setType(URI.create(TYPE_BASE + code.toLowerCase().replace('_', '-')));
        p.setProperty("code", code);
        String traceId = MDC.get(TraceIdFilter.MDC_KEY);
        if (traceId != null) p.setProperty("traceId", traceId);
        return p;
    }

    public static void write(HttpServletResponse response, ObjectMapper mapper, HttpStatus status, String code,
            String detail) throws IOException {
        response.setStatus(status.value());
        response.setContentType(MediaType.APPLICATION_PROBLEM_JSON_VALUE);
        mapper.writeValue(response.getOutputStream(), problem(status, code, detail));
    }
}
