import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import {
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  useEnvironments,
} from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

/** The computer the Welcome page sets up; a menu once another computer is connected. */
export function WelcomeEnvironmentPicker({
  environmentId,
  label,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly disabled: boolean;
  readonly onChange: ((environmentId: EnvironmentId) => void) | undefined;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connected = useConnectedEnvironmentIds();
  const machines = useEnvironmentMachines();
  const choices = environments.filter(
    (environment) =>
      environment.environmentId === environmentId || connected.includes(environment.environmentId),
  );
  if (onChange === undefined || choices.length < 2) return label;
  return (
    <Select
      modal={false}
      value={environmentId}
      onValueChange={(next) => {
        if (next !== null && next !== environmentId) onChange(next);
      }}
      items={choices.map((environment) => ({
        value: environment.environmentId,
        label: environment.label,
      }))}
    >
      {/* Pulled into the sentence: the line keeps its height and the name stays on its baseline. */}
      <span className="-my-1.5 -ms-1.5 -me-0.5 inline-flex align-text-bottom">
        <SelectTrigger
          variant="ghost"
          size="compact"
          disabled={disabled}
          aria-label={gt("Computer to set up")}
        >
          <SelectValue />
        </SelectTrigger>
      </span>
      <SelectPopup alignItemWithTrigger={false}>
        {choices.map((environment) => (
          <SelectItem key={environment.environmentId} value={environment.environmentId}>
            <span className="inline-flex items-center gap-1.5">
              <EnvironmentMachineIcon
                kind={machines.get(environment.environmentId) ?? "server"}
                className="size-3.5"
              />
              {environment.label}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
