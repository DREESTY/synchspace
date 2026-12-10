package com.syncspace.workspace.service;

import java.time.Duration;
import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("syncspace.workspaces")
public record WorkspaceProperties(
        int maxOwnedPerUser,
        int maxMembershipsPerUser,
        Duration deletionRetention,
        Duration purgeInterval,
        Avatar avatar,
        Invitations invitations) {

    public record Avatar(long maxBytes, int minSide, int maxSide) {}

    /** Pending-invitation cap per workspace; minimum gap between emails and total emails per invitation. */
    public record Invitations(int maxPendingPerWorkspace, Duration resendCooldown, int maxSends) {}
}
