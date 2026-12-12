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

## Android APK

```bash
npm install -g eas-cli
eas build --platform android --profile preview
```

Configure an EAS project ID before using cloud builds. Rider APK builds are separate from the main NearKart APK.

## Rider workflow

- Rider email signup/login is separate from Buyer/Seller UI and email confirmation returns to `nearkart-rider://auth/callback`.
- Seller-issued 4-digit activation code is verified by the existing `rider_complete_delivery_partner_invite` RPC (5-minute validity and server-enforced attempt limit).
- Existing rider RPCs are used for profile, delivery requests, acceptance/rejection, pickup and 6-digit buyer delivery OTP verification.
- GPS is sent only for the authenticated rider's own profile row; background tracking starts only after explicit location permission and when the rider goes online.

Some backend RPCs / notification registration must be checked against the live Supabase schema before calling this app production-ready. No Supabase database schema was changed by this app scaffold.
