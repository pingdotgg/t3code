import { mobileBuildLabel, mobileVersionWithCommit } from "./buildInfo.logic";
import Constants from "expo-constants";

export const appBuild = mobileBuildLabel(Constants.expoConfig?.extra, __DEV__);
export const appVersionWithCommit = mobileVersionWithCommit(
  Constants.expoConfig?.version,
  appBuild.commit,
);
