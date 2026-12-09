package com.syncspace.user.api;

import com.syncspace.auth.api.AuthDtos;
import com.syncspace.user.domain.Theme;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.UUID;

public final class MeDtos {

    private MeDtos() {}

    public record MeResponse(UUID id, String email, String username, String fullName, String timezone, Theme theme,
            boolean emailVerified, Instant createdAt, long version) {}

    /** Partial update; null fields are left unchanged. {@code version} is required (optimistic locking). */
    public record UpdateMeRequest(
            @Size(min = 1, max = 100) String fullName,
            @Pattern(regexp = AuthDtos.USERNAME_PATTERN, message = "3–30 letters, digits or underscores") String username,
            @Size(max = 64) String timezone,
            Theme theme,
            @NotNull Long version) {}

    public record ChangePasswordRequest(@NotNull @Size(max = 512) String currentPassword,
            @NotNull @Size(max = 512) String newPassword) {}

    public record ChangePasswordResponse(String accessToken, Instant expiresAt, int sessionsRevoked) {}

    public record ChangeEmailRequest(@NotBlank @Email @Size(max = 254) String newEmail,
            @NotNull @Size(max = 512) String password) {}

    public record SessionView(UUID id, String userAgent, boolean rememberMe, Instant createdAt, Instant lastSeenAt,
            boolean current) {}

    public record RevokedResponse(int revoked) {}
}
