package com.syncspace.workspace.service;

import java.time.Duration;
import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("syncspace.workspaces")
public record WorkspaceProperties(
        int maxOwnedPerUser,
        int maxMembershipsPerUser,
        Duration deletionRetention,
        Duration purgeInterval,
        Avatar avatar) {

    public record Avatar(long maxBytes, int minSide, int maxSide) {}
}
