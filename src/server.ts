
import "dotenv/config";
import app from "./app.js";
import { connectDB, getDB } from "./config/db.js";
import { ensureIndexes } from "./config/indexes.js";

const PORT = process.env.PORT || 5000;

async function startServer() {
  try {
    await connectDB();

    // Best-effort: a failed index build must not stop the API from serving.
    ensureIndexes(getDB()).catch((error) => {
      console.error(
        "[server] index bootstrap failed:",
        error instanceof Error ? error.message : "unknown error"
      );
    });

    app.listen(PORT, () => {
      console.log(`PixelMart server running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
}

startServer();
