import assert from "node:assert/strict";
import { test } from "node:test";
import { extractOutline } from "../web/outline.mjs";

test("extracts C driver structs, macros and multi-line functions", () => {
  const src = `
#define SENSOR_REG(x) ((x) + 1)
#define PLAIN_CONST 42

struct ov5695_dev {
  int fd;
};

static int __init ov5695_probe(
  struct i2c_client *client,
  const struct i2c_device_id *id)
{
  if (client == NULL) {
    return -1;
  }
  return 0;
}

static void ov5695_remove(struct i2c_client *client) {
  return;
}
`;
  const out = extractOutline(src, "drivers/media/i2c/ov5695.c");
  assert.deepEqual(
    out.map((x) => [x.kind, x.name]),
    [
      ["macro", "SENSOR_REG"],
      ["struct", "ov5695_dev"],
      ["fn", "ov5695_probe"],
      ["fn", "ov5695_remove"],
    ],
  );
});

test("extracts Device Tree labeled, overlay and address nodes", () => {
  const dts = `
/dts-v1/;
/ {
  chosen {
    bootargs = "console=ttyFIQ0";
  };
};
&i2c3 {
  status = "okay";
  cam0: ov5695@36 {
    compatible = "ovti,ov5695";
  };
};
`;
  const out = extractOutline(dts, "arch/arm64/boot/dts/rockchip/rk3576.dtsi");
  assert.deepEqual(
    out.map((x) => [x.kind, x.name]),
    [
      ["dts", "/"],
      ["dts", "chosen"],
      ["dts", "&i2c3"],
      ["dts", "cam0: ov5695@36"],
    ],
  );
});

test("extracts Python, Rust, JS/TS, Android.bp and Markdown symbols", () => {
  assert.deepEqual(
    extractOutline("class Host:\n  def run(self):\n    pass\n", "src/host.py").map((x) => [x.kind, x.name]),
    [["class", "Host"], ["fn", "run"]],
  );
  assert.deepEqual(
    extractOutline("pub struct Pool {}\npub async fn dispatch() {}\n", "src/remote.rs").map((x) => [x.kind, x.name]),
    [["struct", "Pool"], ["fn", "dispatch"]],
  );
  assert.deepEqual(
    extractOutline('cc_library_shared {\n  name: "camera.rk3576",\n}\n', "Android.bp").map((x) => [x.kind, x.name]),
    [["mod", "camera.rk3576 (cc_library_shared)"]],
  );
  assert.deepEqual(
    extractOutline("# Title\n```c\n# not heading\n```\n## Section\n", "README.md").map((x) => [x.kind, x.name]),
    [["H1", "Title"], ["H2", "Section"]],
  );
});

test("handles C strings containing /* and multiple block comments on one line", () => {
  const code = `
static const char *glob = "/*";
/* first */ /* second
   continues here */
int after_comments(void) {
  return 0;
}
`;
  assert.deepEqual(
    extractOutline(code, "driver.c").map((x) => [x.kind, x.name]),
    [["fn", "after_comments"]],
  );
});

test("ignores indented control-flow macros like IS_ERR and supports Linux kernel two-line functions", () => {
  const code = `
static int
cam_sensor_probe(struct platform_device *pdev)
{
\tif (IS_ERR(clk)) {
\t\treturn -1;
\t}
\twhile (unlikely(ret < 0)) {
\t\tbreak;
\t}
\treturn 0;
}
`;
  assert.deepEqual(
    extractOutline(code, "drivers/media/cam.c").map((x) => [x.kind, x.name]),
    [["fn", "cam_sensor_probe"]],
  );
});

test("extracts Android .rc services/triggers, .aidl/.hal interfaces/methods, DTS path refs, and C++ enum class", () => {
  const rc = `
import /vendor/etc/init/hw/init.rk.usb.rc
on early-init
    mount debugfs debugfs /sys/kernel/debug
service vendor.camera-provider /vendor/bin/hw/cam_provider
    class hal
`;
  assert.deepEqual(
    extractOutline(rc, "device/rockchip/init.rk3576.rc").map((x) => [x.kind, x.name]),
    [
      ["import", "/vendor/etc/init/hw/init.rk.usb.rc"],
      ["on", "early-init"],
      ["service", "vendor.camera-provider"],
    ],
  );

  const aidl = `
package android.hardware.camera;
@VintfStability
interface ICameraDevice {
    oneway void open(in int id);
    String getName();
}
parcelable CaptureResult;
`;
  assert.deepEqual(
    extractOutline(aidl, "hardware/interfaces/ICameraDevice.aidl").map((x) => [x.kind, x.name]),
    [
      ["interface", "ICameraDevice"],
      ["fn", "open"],
      ["fn", "getName"],
      ["parcelable", "CaptureResult"],
    ],
  );

  const dtso = `
&{/soc/i2c@fe5a0000} {
  status = "okay";
};
`;
  assert.deepEqual(
    extractOutline(dtso, "arch/arm64/boot/dts/cam.dtso").map((x) => [x.kind, x.name]),
    [["dts", "&{/soc/i2c@fe5a0000}"]],
  );

  const cpp = `
enum class PowerState {
  OFF,
  ON,
};
`;
  assert.deepEqual(
    extractOutline(cpp, "hal/power.hpp").map((x) => [x.kind, x.name]),
    [["enum class", "PowerState"]],
  );
});
