import multer from "multer";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME_TYPES.has(file.mimetype)) return cb(null, true);
    const err = new Error("Only JPEG, PNG, WebP or GIF images are allowed");
    err.status = 400;
    return cb(err);
  },
});

export async function uploadToImgBB(file) {
  if (!file?.buffer) {
    const err = new Error("Image file is required");
    err.status = 400;
    throw err;
  }
  if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
    const err = new Error("Unsupported image format");
    err.status = 400;
    throw err;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    const err = new Error("Image exceeds the 5MB limit");
    err.status = 400;
    throw err;
  }
  const apiKey = process.env.IMGBB_API_KEY;
  if (!apiKey) {
    const err = new Error("Image upload is not configured");
    err.status = 500;
    throw err;
  }
  const formData = new FormData();
  formData.append("image", file.buffer.toString("base64"));
  const response = await fetch(`https://api.imgbb.com/1/upload?key=${apiKey}`, {
    method: "POST",
    body: formData,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.success || !data?.data?.url) {
    const err = new Error("Failed to upload image to ImgBB");
    err.status = 502;
    throw err;
  }
  return data.data.url;
}
