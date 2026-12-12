# NearKart Rider

Standalone Expo / React Native Rider app maintained in the `rider` branch of `newv1`.

## Isolation
- App source lives in `rider-app/`; the root Buyer/Seller app is not edited.
- Android application ID: `com.nearkart.rider`.
- Deep-link scheme: `nearkart-rider://`.
- Uses the existing NearKart Supabase project and Firebase Android config from the repository root.

## Setup

```bash
cd rider-app
npm install
npx expo start
```

Optional Supabase config overrides can be supplied with the `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_ANON_KEY` environment variables. The checked-in defaults are the same public project URL and publishable key used by NearKart Main; never place a Supabase service-role/secret key in this app.

## Supabase Auth redirect

In Supabase Dashboard → Authentication → URL Configuration, add `nearkart-rider://auth/callback` to the allowed Redirect URLs so email confirmation returns to the Rider app.

## Android APK

```bash
npm install -g eas-cli
eas build --platform android --profile preview
```

Configure an EAS project ID before using cloud builds. Rider APK builds are separate from the main NearKart APK.

## Rider workflow

- Rider email signup/login is separate from Buyer/Seller UI. Signup stores the invited name, phone and vehicle details in rider auth metadata; confirmation redirects to `nearkart-rider://auth/callback`.
- Seller-issued 4-digit activation code is verified by the live `rider_complete_delivery_partner_invite(p_code)` RPC. The server enforces expiry and attempt limits.
- Existing rider RPCs are used for profile, delivery requests, acceptance/rejection, pickup, 6-digit buyer delivery OTP verification, earnings and GPS updates (`rider_update_location`).
- Foreground and permitted Android background GPS updates run only while the rider is online. Push tokens register through the existing `register_push_token` RPC and Firebase FCM config.

Some backend RPCs / notification registration must be checked against the live Supabase schema before calling this app production-ready. No Supabase database schema was changed by this app scaffold.
