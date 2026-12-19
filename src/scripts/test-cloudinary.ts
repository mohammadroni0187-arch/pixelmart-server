
import "dotenv/config";
import cloudinary from "../config/cloudinary.js";

async function testCloudinary() {
  try {
    const result = await cloudinary.api.ping();

    console.log("Cloudinary connection successful!");
    console.log("Status:", result.status);
  } catch (error) {
    console.error("Cloudinary connection failed:", error);
    process.exitCode = 1;
  }
}

testCloudinary();
