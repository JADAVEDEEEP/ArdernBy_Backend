// The account fields that may leave the server. Anything not listed here (password hash,
// Google subject id, internal flags) is dropped, so a SELECT that grows a column can never
// leak it by accident.
const PUBLIC_FIELDS = [
  "id",
  "full_name",
  "phone",
  "email",
  "gender",
  "role",
  "auth_provider",
  "email_verified",
  "is_active",
  "created_at",
  "updated_at",
];

const publicUser = (user) => {
  if (!user || typeof user !== "object") return user;
  const out = {};
  for (const field of PUBLIC_FIELDS) if (field in user) out[field] = user[field];
  return out;
};

module.exports = { publicUser, PUBLIC_FIELDS };
