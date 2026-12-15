// How many of a user's own past decisions each /reviewed-by-me endpoint
// returns. It used to be 20; the Inbox's Review History is now a filterable
// table with Export to Excel, so it needs the full trail.
export const REVIEW_HISTORY_LIMIT = 5000;
