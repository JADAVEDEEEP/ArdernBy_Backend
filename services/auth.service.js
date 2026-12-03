const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { randomUUID } = require("crypto");

const { poolPromise } = require("../config/sql");

const { getJwtSecret } = require("../config/jwt");
const sendWelcomeEmail = require("../utils/welcomeEmail");
const { OAuth2Client } = require("google-auth-library");

const { passwordProblem } = require("../utils/password-policy");
const { publicUser } = require("../utils/public-user");
const sessionService = require("./session.service");
const googleClient = new OAuth2Client(
  process.env.GOOGLE_CLIENT_ID
);

const {
  generateOTP,
  hashOTP,
  verifyOTP,
} = require("../utils/otp");

// =====================================================
// JWT
// =====================================================

const generateToken = (user) => {
  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
    },
    getJwtSecret(),
    {
      // Privileged sessions are shorter-lived than customer sessions.
      expiresIn: ["admin", "superadmin"].includes(user.role) ? "24h" : "7d",
    }
  );
};

// =====================================================
// FIND USER
// =====================================================

const findUserByEmail = async (email) => {
  const pool = await poolPromise;

  const [rows] = await pool.execute(
    `
      SELECT
        id,
        full_name,
        phone,
        email,
        password_hash,
        gender,
        role,
        auth_provider,
        google_id,
        email_verified,
        is_active,
        updated_at
      FROM profiles
      WHERE email = ?
      LIMIT 1
    `,
    [email]
  );

  return rows[0] || null;
};

// =====================================================
// CREATE CUSTOMER
// =====================================================

const createCustomer = async ({
  fullName,
  phone,
  email,
  password,
}) => {
  const pool = await poolPromise;

  const passwordHash = await bcrypt.hash(password, 12);
  const userId = randomUUID();

  await pool.execute(
    `
      INSERT INTO profiles
      (
        id,
        full_name,
        phone,
        email,
        password_hash,
        role,
        auth_provider,
        email_verified,
        is_active,
        created_at,
        updated_at
      )
      VALUES
      (
        ?,
        ?,
        ?,
        ?,
        ?,
        'customer',
        'email',
        0,
        1,
        UTC_TIMESTAMP(6),
        UTC_TIMESTAMP(6)
      )
    `,
    [
      userId,
      fullName || null,
      phone || null,
      email,
      passwordHash,
    ]
  );

  const [rows] = await pool.execute(
    `
      SELECT
        id,
        full_name,
        phone,
        email,
        role,
        auth_provider,
        email_verified,
        is_active
      FROM profiles
      WHERE id = ?
      LIMIT 1
    `,
    [userId]
  );

  return rows[0] || null;
};

// =====================================================
// SEND OTP
// =====================================================

const sendOTP = async ({
  userId,
  email,
  purpose,
}) => {
  const pool = await poolPromise;

  const otp = generateOTP();

  const otpHash = hashOTP(otp);

  const expiresAt = new Date(
    Date.now() + 10 * 60 * 1000
  );

  // ===================================================
  // INVALIDATE PREVIOUS OTP
  // ===================================================

  await pool.execute(
    `
      UPDATE email_otps
      SET used_at = UTC_TIMESTAMP(6)
      WHERE
        email = ?
        AND purpose = ?
        AND used_at IS NULL
    `,
    [
      email,
      purpose,
    ]
  );

  // ===================================================
  // SAVE OTP HASH
  // ===================================================

  const otpId = randomUUID();

  await pool.execute(
    `
      INSERT INTO email_otps
      (
        id,
        user_id,
        email,
        otp_hash,
        purpose,
        expires_at,
        attempts,
        created_at
      )
      VALUES
      (
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        0,
        UTC_TIMESTAMP(6)
      )
    `,
    [
      otpId,
      userId,
      email,
      otpHash,
      purpose,
      expiresAt,
    ]
  );

  // ===================================================
  // SEND OTP EMAIL
  // ===================================================

  // Delivered in the background: whether an address belongs to an account must not be
  // readable from how long the response takes (an SMTP round trip would give it away).
  // A failed send is logged WITHOUT the address or the code; the user can request a new code.
  Promise.resolve()
    .then(() =>
      require("./notification.service").deliver({
        to: email,
        template: "account_otp",
        data: { code: otp, purpose },
      })
    )
    .catch((error) => console.error("OTP e-mail failed:", purpose, error.code || error.message));
};

// One answer for every way a code can be wrong (unknown address, no code, wrong, used,
// expired, too many tries, inactive account): the response must not say which.
const OTP_FAILURE = "Invalid or expired code. Please request a new one.";
const otpFailure = () => new Error(OTP_FAILURE);

// Used for the dummy password check when no account exists, so "no such account" costs
// the same bcrypt time as "wrong password".
const DUMMY_HASH = bcrypt.hashSync("kovenik-dummy-password-for-timing", 12);

const AUTH_STEP_RESPONSE = {
  requiresOTP: true,
  purpose: "login",
  message:
    "If the details are correct, a verification code is on its way to your email. " +
    "Didn't get one? Check the address and password, continue with Google, or reset your password.",
};

// =====================================================
// AUTH
// ONE API → REGISTER OR LOGIN
// =====================================================

// Login and sign-up are one form, so the answer must not depend on which it was:
//   * unknown email            -> account created, verification code sent
//   * known email + right pw   -> login code sent
//   * known email + wrong pw / Google-only / inactive -> nothing sent
// ...and the HTTP response is IDENTICAL in all three (same status, body and timing class).
// `_internal` is for the controller (audit log) and is stripped before it is sent.
const authenticate = async ({
  fullName,
  phone,
  email,
  password,
}) => {
  const user = await findUserByEmail(email);

  if (!user) {
    const newUser = await createCustomer({
      fullName,
      phone,
      email,
      password,
    });

    await sendOTP({
      userId: newUser.id,
      email: newUser.email,
      purpose: "email_verification",
    });

    return { ...AUTH_STEP_RESPONSE, _internal: { isNewUser: true, userId: newUser.id, email: newUser.email } };
  }

  // Always spend one bcrypt comparison, whatever the account looks like.
  const canUsePassword = user.is_active && Boolean(user.password_hash);
  const passwordMatch = await bcrypt.compare(password, canUsePassword ? user.password_hash : DUMMY_HASH);

  if (canUsePassword && passwordMatch) {
    await sendOTP({
      userId: user.id,
      email: user.email,
      purpose: "login",
    });
  }

  return { ...AUTH_STEP_RESPONSE, _internal: { isNewUser: false } };
};

// =====================================================
// VERIFY OTP
// =====================================================

const verifyUserOTP = async ({
  email,
  otp,
  purpose,
}) => {
  const pool = await poolPromise;

  const [rows] = await pool.execute(
    `
      SELECT
        id,
        user_id,
        email,
        otp_hash,
        purpose,
        expires_at,
        attempts,
        used_at
      FROM email_otps
      WHERE
        email = ?
        AND purpose IN (?, ?)
        AND used_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1
    `,
    [
      email,
      purpose,
      // The sign-in form is the same for new and returning people, so a "login" code may
      // actually be the e-mail-verification code of a brand-new account.
      purpose === "login" ? "email_verification" : purpose,
    ]
  );

  const otpRecord = rows[0];

  if (!otpRecord) {
    throw otpFailure();
  }

  // What the code was issued for (decides "verify the e-mail" below), not what the client said.
  purpose = otpRecord.purpose;

  // The attempt is counted BEFORE the code is compared, in one atomic statement that
  // also enforces the limit. Reading the counter first and bumping it after a wrong
  // guess lets a burst of parallel requests all see "0 attempts" and guess for free.
  const [claimed] = await pool.execute(
    `
      UPDATE email_otps
      SET attempts = attempts + 1
      WHERE id = ?
        AND attempts < 5
        AND used_at IS NULL
    `,
    [otpRecord.id]
  );

  if (!claimed || claimed.affectedRows === 0) {
    throw otpFailure();
  }

  if (
    new Date(otpRecord.expires_at).getTime() <
    Date.now()
  ) {
    throw otpFailure();
  }

  const valid = verifyOTP(
    otp,
    otpRecord.otp_hash
  );

  if (!valid) {
    throw otpFailure();
  }

  // ===================================================
  // MARK OTP USED
  // ===================================================

  // Single use, atomically: two parallel requests carrying the same correct code
  // cannot both succeed.
  const [consumed] = await pool.execute(
    `
      UPDATE email_otps
      SET used_at = UTC_TIMESTAMP(6)
      WHERE id = ?
        AND used_at IS NULL
    `,
    [otpRecord.id]
  );

  if (!consumed || consumed.affectedRows === 0) {
    throw otpFailure();
  }

  // ===================================================
  // MARK EMAIL VERIFIED
  // ===================================================

  if (purpose === "email_verification") {
    await pool.execute(
      `
        UPDATE profiles
        SET
          email_verified = 1,
          updated_at = UTC_TIMESTAMP(6)
        WHERE id = ?
      `,
      [otpRecord.user_id]
    );
  }

  // ===================================================
  // GET USER
  // ===================================================

  const [userRows] = await pool.execute(
    `
      SELECT
        id,
        full_name,
        phone,
        email,
        gender,
        role,
        auth_provider,
        email_verified,
        is_active,
        updated_at
      FROM profiles
      WHERE id = ?
      LIMIT 1
    `,
    [otpRecord.user_id]
  );

  const user = userRows[0];

  if (!user || !user.is_active) {
    throw otpFailure();
  }

  // ===================================================
  // PASSWORD RESET OTP
  // OTP VERIFIED → SHORT-LIVED RESET TOKEN
  // ===================================================

  if (purpose === "password_reset") {

    if (user.auth_provider === "google") {
      throw otpFailure();
    }

    const resetToken = jwt.sign(
      {
        id: user.id,
        email: user.email,
        purpose: "password_reset",
      },
      getJwtSecret(),
      {
        expiresIn: "10m",
      }
    );

    return {
      resetToken,
      purpose: "password_reset",
      message:
        "OTP verified. You can now reset your password.",
    };
  }

  // ===================================================
  // WELCOME EMAIL
  // ONLY AFTER NEW USER VERIFICATION
  // ===================================================

  if (purpose === "email_verification") {
    await sendWelcomeEmail({
      email: user.email,
      name: user.full_name,
    });
  }

  // ===================================================
  // JWT
  // ===================================================

  const token = generateToken(user);

  return {
    token,
    user,
  };
};

// =====================================================
// FORGOT PASSWORD — REQUEST OTP
// =====================================================

const RESET_RESPONSE = {
  message:
    "If an account exists with this email, a password reset OTP has been sent.",
};

const requestPasswordReset = async (email) => {
  const normalizedEmail =
    email.trim().toLowerCase();

  const user =
    await findUserByEmail(
      normalizedEmail
    );

  // The same answer whether or not the address has an account, a password, or is active
  // (no ids, no flags, no "requiresOTP"): this prevents account enumeration.
  if (user && user.is_active && user.password_hash && user.auth_provider !== "google") {
    await sendOTP({
      userId: user.id,
      email: user.email,
      purpose: "password_reset",
    });
  }

  return { ...RESET_RESPONSE };
};

// =====================================================
// RESEND OTP
// =====================================================

const resendOTP = async ({
  email,
  purpose,
}) => {
  const normalizedEmail =
    email.trim().toLowerCase();

  const allowedPurposes = [
    "login",
    "email_verification",
    "password_reset",
  ];

  if (!allowedPurposes.includes(purpose)) {
    throw new Error(
      "Invalid OTP purpose."
    );
  }

  const user =
    await findUserByEmail(
      normalizedEmail
    );

  // Always the same answer. A code is only sent when it makes sense for this account.
  const usable =
    user &&
    user.is_active &&
    !(purpose === "password_reset" && (user.auth_provider === "google" || !user.password_hash));

  if (usable) {
    // "login" and "email_verification" are interchangeable for the same sign-in form:
    // send the kind the account actually needs.
    const effective =
      purpose === "password_reset"
        ? "password_reset"
        : user.email_verified
        ? "login"
        : "email_verification";

    await sendOTP({
      userId: user.id,
      email: user.email,
      purpose: effective,
    });
  }

  return {
    purpose,
    message:
      "If the details are correct, a new code has been sent to your email.",
  };
};

// =====================================================
// RESET PASSWORD
// OTP VERIFIED → RESET TOKEN REQUIRED
// =====================================================

const resetPassword = async ({
  resetToken,
  newPassword,
}) => {

  if (!resetToken) {
    throw new Error(
      "Password reset token is required."
    );
  }

  if (!newPassword) {
    throw new Error(
      "New password is required."
    );
  }

  const weakReset = passwordProblem(newPassword);
  if (weakReset) {
    throw new Error(weakReset);
  }

  let decoded;

  try {
    decoded = jwt.verify(
      resetToken,
      getJwtSecret(),
      { algorithms: ["HS256"] }
    );
  } catch (error) {
    throw new Error(
      "Password reset session is invalid or has expired."
    );
  }

  // ===================================================
  // RESET TOKEN MUST BE SPECIFICALLY FOR
  // PASSWORD RESET
  // ===================================================

  if (
    !decoded ||
    decoded.purpose !== "password_reset" ||
    !decoded.id ||
    !decoded.email ||
    !decoded.iat
  ) {
    throw new Error(
      "Invalid password reset token."
    );
  }

  const pool = await poolPromise;

  const [rows] = await pool.execute(
    `
      SELECT
        id,
        email,
        full_name,
        password_hash,
        auth_provider,
        is_active,
        updated_at
      FROM profiles
      WHERE
        id = ?
        AND email = ?
        AND is_active = 1
      LIMIT 1
    `,
    [
      decoded.id,
      decoded.email,
    ]
  );

  if (rows.length === 0) {
    throw new Error(
      "User not found."
    );
  }

  const user = rows[0];

  // ===================================================
  // GOOGLE ACCOUNT
  // ===================================================

  if (user.auth_provider === "google") {
    throw new Error(
      "Google accounts cannot use password reset."
    );
  }

  // ===================================================
  // PREVENT RESET TOKEN REUSE
  //
  // If password was already changed after
  // this token was issued, reject the token.
  // ===================================================

  if (user.updated_at) {

    const updatedAt =
      new Date(
        user.updated_at
      ).getTime();

    const tokenIssuedAt =
      decoded.iat * 1000;

    if (updatedAt > tokenIssuedAt) {
      throw new Error(
        "Password reset session is no longer valid."
      );
    }
  }

  // ===================================================
  // DON'T ALLOW SAME PASSWORD
  // ===================================================

  if (user.password_hash) {

    const samePassword =
      await bcrypt.compare(
        newPassword,
        user.password_hash
      );

    if (samePassword) {
      throw new Error(
        "New password must be different from current password."
      );
    }
  }

  // ===================================================
  // HASH NEW PASSWORD
  // ===================================================

  const newPasswordHash =
    await bcrypt.hash(
      newPassword,
      12
    );

  // ===================================================
  // UPDATE PASSWORD
  // ===================================================

  await pool.execute(
    `
      UPDATE profiles
      SET
        password_hash = ?,
        auth_provider = 'email',
        email_verified = 1,
        updated_at = UTC_TIMESTAMP(6)
      WHERE
        id = ?
        AND is_active = 1
    `,
    [
      newPasswordHash,
      user.id,
    ]
  );

  // Anyone holding a session from before the reset (a thief with the old password,
  // a stolen token) is signed out. The owner simply signs in again.
  await sessionService.revokeAll(user.id);

  // Security notice. Best effort: never blocks or fails the reset.
  try {
    await require("./notification.service").send({
      dedupeKey: `password-changed:${user.id}:${Date.now()}`,
      to: user.email,
      template: "password_changed",
      data: { name: user.full_name ? String(user.full_name).split(" ")[0] : "", changedAt: new Date() },
    });
  } catch (_) {}

  return true;
};

// =====================================================
// GOOGLE LOGIN
// =====================================================

const googleLogin = async (credential) => {

  if (!credential) {
    throw new Error(
      "Google credential is required."
    );
  }

  // Without an audience, verifyIdToken accepts a Google ID token issued to ANY app:
  // a site the victim signed in to could replay it here and become that victim.
  const googleAudience = String(process.env.GOOGLE_CLIENT_ID || "").trim();
  if (!googleAudience) {
    throw new Error("Google sign-in is not available right now.");
  }

  // ===================================================
  // VERIFY GOOGLE ID TOKEN
  // ===================================================

  const ticket =
    await googleClient.verifyIdToken({
      idToken: credential,
      audience: googleAudience,
    });

  const payload =
    ticket.getPayload();

  const {
    sub: googleId,
    email,
    name,
    email_verified,
  } = payload;

  if (!email || !email_verified) {
    throw new Error(
      "Google email is not verified."
    );
  }

  const normalizedEmail =
    email.trim().toLowerCase();

  // ===================================================
  // FIND EXISTING USER
  // ===================================================

  const existingUser =
    await findUserByEmail(
      normalizedEmail
    );

  // ===================================================
  // EXISTING USER
  // ===================================================

  if (existingUser) {

    // =================================================
    // PREVIOUSLY DELETED / INACTIVE USER
    // =================================================

    if (!existingUser.is_active) {
      // Only a customer who deleted their own account may be revived this way.
      // A deactivated admin must be re-enabled by the store owner in the database.
      if (existingUser.role !== "customer") {
        throw new Error(
          "Your account is inactive."
        );
      }

      const pool =
        await poolPromise;

      await pool.execute(
        `
          UPDATE profiles
          SET
            full_name = ?,
            phone = NULL,
            email = ?,
            password_hash = NULL,
            auth_provider = 'google',
            google_id = ?,
            email_verified = 1,
            is_active = 1,
            updated_at = UTC_TIMESTAMP(6)
          WHERE id = ?
        `,
        [
          name || null,
          normalizedEmail,
          googleId,
          existingUser.id,
        ]
      );

      // ===============================================
      // GET UPDATED USER AFTER UPDATE
      // ===============================================

      const [userRows] =
        await pool.execute(
          `
            SELECT
              id,
              full_name,
              phone,
              email,
              gender,
              role,
              auth_provider,
              google_id,
              email_verified,
              is_active,
              updated_at
            FROM profiles
            WHERE id = ?
            LIMIT 1
          `,
          [existingUser.id]
        );

      const user =
        userRows[0];

      if (!user) {
        throw new Error(
          "Unable to reactivate account."
        );
      }

      // ===============================================
      // WELCOME EMAIL
      // ===============================================

      await sendWelcomeEmail({
        email: user.email,
        name: user.full_name,
      });

      return {
        token: generateToken(user),
        user,
        isNewUser: true,
      };
    }

    // =================================================
    // ACTIVE EMAIL/PASSWORD ACCOUNT
    // =================================================

    if (
      existingUser.auth_provider ===
      "email"
    ) {
      throw new Error(
        "An account already exists with this email. Please login with email and password."
      );
    }

    // =================================================
    // ACTIVE GOOGLE ACCOUNT
    // =================================================

    if (
      existingUser.google_id !==
      googleId
    ) {
      throw new Error(
        "Google account does not match."
      );
    }

    return {
      token:
        generateToken(existingUser),

      // findUserByEmail also reads the password hash and Google id: never send those.
      user: publicUser(existingUser),

      isNewUser: false,
    };
  }

  // ===================================================
  // BRAND NEW GOOGLE USER
  // ===================================================

  const pool =
    await poolPromise;

  const userId =
    randomUUID();

  await pool.execute(
    `
      INSERT INTO profiles
      (
        id,
        full_name,
        email,
        password_hash,
        role,
        auth_provider,
        google_id,
        email_verified,
        is_active,
        created_at,
        updated_at
      )
      VALUES
      (
        ?,
        ?,
        ?,
        NULL,
        'customer',
        'google',
        ?,
        1,
        1,
        UTC_TIMESTAMP(6),
        UTC_TIMESTAMP(6)
      )
    `,
    [
      userId,
      name || null,
      normalizedEmail,
      googleId,
    ]
  );

  // ===================================================
  // GET NEWLY CREATED USER
  // ===================================================

  const [userRows] =
    await pool.execute(
      `
        SELECT
          id,
          full_name,
          phone,
          email,
          gender,
          role,
          auth_provider,
          google_id,
          email_verified,
          is_active,
          updated_at
        FROM profiles
        WHERE email = ?
        ORDER BY created_at DESC
        LIMIT 1
      `,
      [normalizedEmail]
    );

  const user =
    userRows[0];

  if (!user) {
    throw new Error(
      "Google account could not be created."
    );
  }

  // ===================================================
  // WELCOME EMAIL
  // ===================================================

  await sendWelcomeEmail({
    email: user.email,
    name: user.full_name,
  });

  // ===================================================
  // RETURN
  // ===================================================

  return {
    token:
      generateToken(user),

    user,

    isNewUser: true,
  };
};

// =====================================================
// EXPORTS
// =====================================================

module.exports = {
  authenticate,
  verifyUserOTP,
  sendOTP,
  googleLogin,
  requestPasswordReset,
  resendOTP,
  resetPassword,
};