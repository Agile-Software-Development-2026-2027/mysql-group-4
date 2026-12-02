import { Component, HostListener, inject, signal } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { ToastComponent } from './components/toast/toast';
import { NotificationService } from './services/notification.service';

const PICKER_INPUT_TYPES = new Set(['date', 'time', 'datetime-local', 'month']);

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, ToastComponent],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  protected readonly title = signal('frontend');
  private readonly notificationService = inject(NotificationService);

  @HostListener('document:click', ['$event'])
  openNativePicker(event: MouseEvent): void {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !PICKER_INPUT_TYPES.has(input.type)) return;
    if (input.readOnly || !window.matchMedia('(pointer: coarse)').matches) return;
    try {
      input.showPicker();
    } catch {
      return;
    }
  }
}
