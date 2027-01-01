import { fakeAsync, TestBed, tick } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of, Subject, throwError } from 'rxjs';

import { GatewayApi } from '../gateway-api';
import { Session } from '../session';
import { History } from './history';

describe('listener history clearing', () => {
  it('confirms, disables the action while pending, and reloads after success', fakeAsync(() => {
    const response = new Subject<void>();
    const clearHistory = jest.fn(() => response);
    const historyPage = jest.fn(() => of({ records: [], nextCursor: null }));
    TestBed.configureTestingModule({
      imports: [History],
      providers: [
        provideRouter([]),
        { provide: Session, useValue: { tokenChanges: new BehaviorSubject('token') } },
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ listenerId: 'one' })) } },
        { provide: GatewayApi, useValue: {
          listeners: () => of([{ id: 'one', name: 'Listener', endpoints: [] }]),
          monitoring: () => of({ statistics: null }),
          historyPage,
          clearHistory,
        } },
      ],
    });
    const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    const fixture = TestBed.createComponent(History);
    tick();
    fixture.detectChanges();
    const button = () => Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find((item) => item.textContent?.includes('Clear history'))!;
    button().click();
    expect(clearHistory).not.toHaveBeenCalled();
    button().click();
    fixture.detectChanges();
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('regardless of filters'));
    expect(clearHistory).toHaveBeenCalledWith('one');
    expect(fixture.nativeElement.textContent).toContain('Clearing history');
    expect(fixture.nativeElement.querySelector('button[disabled]')).not.toBeNull();
    response.next();
    response.complete();
    tick();
    fixture.detectChanges();
    expect(historyPage).toHaveBeenCalledTimes(2);
    expect(button().disabled).toBe(false);
    fixture.destroy();
    confirm.mockRestore();
  }));

  it('displays deletion errors without clearing the page', fakeAsync(() => {
    TestBed.configureTestingModule({
      imports: [History],
      providers: [
        provideRouter([]),
        { provide: Session, useValue: { tokenChanges: new BehaviorSubject('token') } },
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ listenerId: 'one' })) } },
        { provide: GatewayApi, useValue: {
          listeners: () => of([{ id: 'one', name: 'Listener', endpoints: [] }]),
          monitoring: () => of({ statistics: null }),
          historyPage: () => of({ records: [], nextCursor: null }),
          clearHistory: () => throwError(() => new Error('Deletion failed')),
        } },
      ],
    });
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
    const fixture = TestBed.createComponent(History);
    tick();
    fixture.detectChanges();
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find((item) => item.textContent?.includes('Clear history'))!;
    button.click();
    tick();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Failed to clear history: Deletion failed');
    expect(button.disabled).toBe(false);
    fixture.destroy();
    confirm.mockRestore();
  }));
});
