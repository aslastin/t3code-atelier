import { THREAD_TOPIC_TITLE_MAX_LENGTH } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useId, useState } from "react";
import { create } from "zustand";

import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

// Atelier fork: names a new topic, or renames one given its current name.

type Request = {
  readonly id: number;
  readonly current: string | null;
  readonly resolve: (title: string | null) => void;
};
const useRequest = create<{ request: Request | null }>(() => ({ request: null }));
let nextRequestId = 0;

export function requestTopicName(current?: string): Promise<string | null> {
  useRequest.getState().request?.resolve(null);
  return new Promise((resolve) =>
    useRequest.setState({ request: { id: nextRequestId++, current: current ?? null, resolve } }),
  );
}

function finish(title: string | null) {
  const request = useRequest.getState().request;
  useRequest.setState({ request: null });
  request?.resolve(title);
}

export function TopicNameDialogHost() {
  const request = useRequest((state) => state.request);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves a pending name request with null when the host unmounts
  useEffect(() => () => finish(null), []);
  // A new request remounts the dialog, so its field starts from that request's name.
  return request ? <TopicNameDialog key={request.id} current={request.current} /> : null;
}

function TopicNameDialog(props: { readonly current: string | null }) {
  const gt = useGT();
  const id = useId();
  const renaming = props.current !== null;
  const [title, setTitle] = useState(props.current ?? "");
  const trimmed = title.trim();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) finish(null);
      }}
    >
      <DialogPopup className="sm:max-w-sm">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed.length > 0) finish(trimmed);
          }}
        >
          <DialogHeader>
            <DialogTitle>{renaming ? <T>Rename topic</T> : <T>New topic</T>}</DialogTitle>
            <DialogDescription>
              <T>Topics group a project's threads in the sidebar.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Label className="flex flex-col items-stretch" htmlFor={id}>
              <T>Name</T>
              <Input
                nativeInput
                id={id}
                autoFocus
                onFocus={(event) => event.currentTarget.select()}
                required
                maxLength={THREAD_TOPIC_TITLE_MAX_LENGTH}
                placeholder={gt`Topic name`}
                value={title}
                onChange={(event) => setTitle(event.target.value.replace(/[\r\n]/g, " "))}
              />
            </Label>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => finish(null)}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={trimmed.length === 0}>
              {renaming ? <T context="verb">Rename</T> : <T context="verb">Create</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
