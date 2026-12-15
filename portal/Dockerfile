ARG BASE_IMAGE
FROM ${BASE_IMAGE}
COPY --chown=seat:seat CrabOSController.php app/Http/Controllers/CrabOSController.php
COPY --chown=seat:seat crabos.php routes/crabos.php
COPY --chown=seat:seat crabos.blade.php resources/views/crabos.blade.php
RUN php -l app/Http/Controllers/CrabOSController.php && php -l routes/crabos.php && \
    grep -q 'href="/marketplace"' resources/views/unified/index.blade.php && \
    ! grep -q 'crabos.php' routes/unified.php && \
    printf '\nrequire __DIR__."/crabos.php";\n' >> routes/unified.php && \
    sed -i 's|<a href="/marketplace">|<a href="/crabos"><strong>CrabOS</strong><small>Крабство, продажи, доход по дням и кошельки пилотов SeAT</small></a><a href="/marketplace">|' resources/views/unified/index.blade.php && \
    grep -q 'href="/crabos"' resources/views/unified/index.blade.php
