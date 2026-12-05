import app from "./app.json";

const profile = process.env.EAS_BUILD_PROFILE || process.env.EXPO_PUBLIC_BUILD_PROFILE || "development";

export default {
  expo: {
    ...app.expo,
    extra: {
      buildProfile: profile,
    },
  },
};
