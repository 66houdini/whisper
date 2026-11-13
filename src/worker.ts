// Placeholder entry point. Routes, the queue consumer and the cron handler arrive in later milestones.
export default {
  async fetch(): Promise<Response> {
    return Response.json({ error: "not_found" }, { status: 404 });
  },
} satisfies ExportedHandler;
