import type { ReactNode } from "react";
import logo from "../icons/logo.png";

/** The app's logo and name, at the top of the left column. */
export function Brand({ children }: { children?: ReactNode }) {
  return (
    <div className="brand">
      <img src={logo} alt="" width={34} height={34} />
      <p>Thiên Cơ Các</p>
      {children}
    </div>
  );
}
