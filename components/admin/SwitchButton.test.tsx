import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { SwitchButton } from "./SwitchButton";

const markup = (checked: boolean, disabled = false) =>
  renderToStaticMarkup(
    <SwitchButton
      checked={checked}
      onCheckedChange={() => {}}
      disabled={disabled}
      aria-label="Trusted Lender: Ada Lovelace"
    />,
  );

describe("SwitchButton", () => {
  test("is a button that says it is a switch, and whether it is on", () => {
    const on = markup(true);
    expect(on).toContain('role="switch"');
    expect(on).toContain('type="button"');
    expect(on).toContain('aria-checked="true"');
    const off = markup(false);
    expect(off).toContain('role="switch"');
    expect(off).toContain('aria-checked="false"');
  });

  test("carries the name it was given", () => {
    expect(markup(false)).toContain('aria-label="Trusted Lender: Ada Lovelace"');
  });

  test("can be switched off from use while the server answers", () => {
    expect(markup(false)).not.toContain('disabled=""');
    expect(markup(false, true)).toContain('disabled=""');
  });

  // It has no hooks, so it can be called as a function to reach the click handler the browser
  // would run.
  test("asks for the opposite of what it shows when it is pressed", () => {
    const onCheckedChange = vi.fn();
    SwitchButton({ checked: false, onCheckedChange }).props.onClick();
    expect(onCheckedChange).toHaveBeenLastCalledWith(true);
    SwitchButton({ checked: true, onCheckedChange }).props.onClick();
    expect(onCheckedChange).toHaveBeenLastCalledWith(false);
    expect(onCheckedChange).toHaveBeenCalledTimes(2);
  });
});
