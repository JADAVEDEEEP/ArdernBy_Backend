const cloudinary = require("../config/cloudinary");

// All photos upload at the same time; the returned list keeps the order they were chosen in.
const uploadProductImages = async (files) => {
  const results = await Promise.allSettled(
    files.map(
      (file) =>
        new Promise((resolve, reject) => {
          const stream = cloudinary.uploader.upload_stream(
            { folder: "ardenby/products", resource_type: "image" },
            (error, result) => (error ? reject(error) : resolve(result))
          );
          stream.end(file.buffer);
        })
    )
  );

  const failed = results.find((r) => r.status === "rejected");
  if (failed) {
    await Promise.all(
      results
        .filter((r) => r.status === "fulfilled")
        .map((r) => cloudinary.uploader.destroy(r.value.public_id).catch(() => {}))
    );
    throw failed.reason;
  }

  return results.map((r, i) => ({
    url: r.value.secure_url,
    publicId: r.value.public_id,
    originalName: files[i].originalname,
  }));
};

const uploadReviewImages = async (files) => {
  const uploaded = [];

  try {
    for (const file of files) {
      const result = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: "ardenby/reviews",
            resource_type: "image",
            // Re-encode and cap the size so a customer upload is never served raw.
            transformation: [
              { width: 1600, height: 1600, crop: "limit", quality: "auto", fetch_format: "auto" },
            ],
          },
          (error, res) => (error ? reject(error) : resolve(res))
        );

        stream.end(file.buffer);
      });

      uploaded.push({ url: result.secure_url, publicId: result.public_id });
    }
  } catch (error) {
    await Promise.all(
      uploaded.map((item) => cloudinary.uploader.destroy(item.publicId).catch(() => {}))
    );
    throw error;
  }

  return uploaded;
};

const deleteProductImage = async (publicId) => {
  return cloudinary.uploader.destroy(publicId);
};

module.exports = {
  uploadProductImages,
  uploadReviewImages,
  deleteProductImage,
};