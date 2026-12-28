import disableDirective from "./disable-directive.ts";
import noFixedSleep from "./no-fixed-sleep.ts";
import noFlakeMasking from "./no-flake-masking.ts";
import noModuleMock from "./no-module-mock.ts";

export default {
  meta: { name: "dori-testing" },
  rules: {
    "disable-directive": disableDirective,
    "no-fixed-sleep": noFixedSleep,
    "no-flake-masking": noFlakeMasking,
    "no-module-mock": noModuleMock,
  },
};
