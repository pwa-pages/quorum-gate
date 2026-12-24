import { fakeAsync, TestBed, tick } from "@angular/core/testing";
import { ActivatedRoute, convertToParamMap } from "@angular/router";
import { BehaviorSubject, of, throwError } from "rxjs";
import { GatewayApi } from "../gateway-api";
import { Session } from "../session";
import { ListenerConfig } from "./listener-config";

describe("listener config editor", () => {
  it("shows credentials and saves the edited JSON, preserving edits on failure", fakeAsync(() => {
    const snapshot = {
      revision: "revision",
      configuration: {
        version: 2,
        listeners: [
          {
            id: "one",
            endpoints: [
              {
                authentication: {
                  type: "basic",
                  username: "name",
                  password: "pass",
                },
              },
            ],
          },
        ],
      },
    };
    const save = jest
      .fn()
      .mockReturnValueOnce(
        throwError(() => ({ status: 400, error: { error: "Invalid quorum" } })),
      )
      .mockReturnValueOnce(of({ ...snapshot, revision: "next" }));
    TestBed.configureTestingModule({
      imports: [ListenerConfig],
      providers: [
        {
          provide: GatewayApi,
          useValue: {
            listenerConfiguration: () => of(snapshot),
            saveListenerConfiguration: save,
          },
        },
        {
          provide: Session,
          useValue: { tokenChanges: new BehaviorSubject("token") },
        },
        {
          provide: ActivatedRoute,
          useValue: { paramMap: of(convertToParamMap({})) },
        },
      ],
    });
    const fixture = TestBed.createComponent(ListenerConfig);
    fixture.detectChanges();
    const textarea: HTMLTextAreaElement =
      fixture.nativeElement.querySelector("textarea");
    expect(textarea.value).toContain('"password": "pass"');
    textarea.value = '{"version": 2, "listeners": []}';
    textarea.dispatchEvent(new Event("input"));
    const button: HTMLButtonElement =
      fixture.nativeElement.querySelector("button");
    button.click();
    tick();
    fixture.detectChanges();
    expect(save).toHaveBeenCalledWith("revision", textarea.value);
    expect(fixture.nativeElement.textContent).toContain("Invalid quorum");
    expect(textarea.value).toBe('{"version": 2, "listeners": []}');
    button.click();
    tick();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(
      "Listener configuration saved.",
    );
    fixture.destroy();
  }));
});
