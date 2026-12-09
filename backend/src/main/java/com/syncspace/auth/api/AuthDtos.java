package com.syncspace.auth.api;

import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.UUID;

/** Request/response bodies for /api/v1/auth (docs/API_DOCUMENTATION.md "Auth"). */
public final class AuthDtos {

    private AuthDtos() {}

    public static final String USERNAME_PATTERN = "^[A-Za-z0-9_]{3,30}$";

    public record RegisterRequest(
            @NotBlank @Size(max = 100) String fullName,
            @NotBlank @Pattern(regexp = USERNAME_PATTERN, message = "3–30 letters, digits or underscores") String username,
            @NotBlank @Email @Size(max = 254) String email,
            @NotNull @Size(max = 512) String password,
            @AssertTrue(message = "You must accept the terms") boolean acceptTerms) {}

    public record TokenRequest(@NotBlank @Size(max = 128) String token) {}

    public record EmailRequest(@NotBlank @Email @Size(max = 254) String email) {}

    public record LoginRequest(
            @NotBlank @Email @Size(max = 254) String email,
            @NotNull @Size(max = 512) String password,
            boolean rememberMe) {}

    public record ResetPasswordRequest(@NotBlank @Size(max = 128) String token, @NotNull @Size(max = 512) String newPassword) {}

    public record UserSummary(UUID id, String email, String username, String fullName, boolean emailVerified) {}

    public record AuthResponse(String accessToken, Instant expiresAt, UserSummary user) {}

    public record AcceptedResponse(String message) {}

    public record VerifyEmailResponse(boolean emailChanged) {}
}
