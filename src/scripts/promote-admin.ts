
import "dotenv/config";
import { connectDB, getDB, mongoClient } from "../config/db.js";

async function promoteAdmin() {
  try {
    const email = process.env.ADMIN_EMAIL;

    if (!email) {
      throw new Error("ADMIN_EMAIL is missing");
    }

    await connectDB();

    const users = getDB().collection("user");

    const existingUser = await users.findOne({ email });

    if (!existingUser) {
      throw new Error("User not found. Please sign up first.");
    }

    if (existingUser.role === "admin") {
      console.log("This user is already an admin.");
      return;
    }

    await users.updateOne(
      { _id: existingUser._id },
      { $set: { role: "admin" } }
    );

    console.log(`Admin role assigned successfully to ${email}`);
  } catch (error) {
    console.error("Admin promotion failed:", error);
    process.exitCode = 1;
  } finally {
    await mongoClient.close();
  }
}

promoteAdmin();
