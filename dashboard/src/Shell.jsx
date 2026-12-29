/* eslint-disable react/prop-types */
import { ThemeProvider, useTheme } from "./preferences/Theme";
import "./ui/matrix-green/green.css";
import { Hardware } from "./ui/hardware/hardware";
import { Toasts } from "./ui/hardware/toaster";

const KEY_COLOR = { l: 0.64, c: 0.31, h: 48 };


export function Shell({ children }) {
  return <ThemeProvider><Skin>{children}</Skin></ThemeProvider>;
}

function Skin({ children }) {
  const { green } = useTheme();
  return (
    <Hardware data-skin={green ? "matrix-green" : "hardware"} keyColor={KEY_COLOR} className="min-h-screen">
      {children}
      <Toasts />
    </Hardware>
  );
}
