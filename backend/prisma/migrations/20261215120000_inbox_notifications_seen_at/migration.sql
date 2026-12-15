-- Inbox notifications: when each user last looked at them.
ALTER TABLE "User" ADD COLUMN "notificationsSeenAt" TIMESTAMP(3);
