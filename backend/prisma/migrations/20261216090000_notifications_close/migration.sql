-- Inbox notifications: closing one ("x") or all of them ("Close all").
ALTER TABLE "User" ADD COLUMN "notificationsClearedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "dismissedNotificationIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
